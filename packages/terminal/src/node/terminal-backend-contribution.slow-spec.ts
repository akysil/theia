// *****************************************************************************
// Copyright (C) 2018 Ericsson and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createTerminalTestContainer } from './test/terminal-test-container.js';
import { expect } from 'chai';
import { BackendApplication } from '@theia/core/lib/node/backend-application';
import { IShellTerminalServer } from '../common/shell-terminal-protocol.js';
import * as http from 'http';
import * as https from 'https';
import { Readable } from 'stream';
import { ITerminalServer, terminalsPath } from '../common/terminal-protocol.js';
import { TestWebSocketChannelSetup } from '@theia/core/lib/node/messaging/test/test-web-socket-channel';
import { Channel } from '@theia/core';
import { MultiRingBuffer, Process, ProcessManager, TaskTerminalProcess, TaskTerminalProcessFactory, TerminalProcess, TerminalProcessOptions } from '@theia/process/lib/node';
import { MessagingService } from '@theia/core/lib/node/messaging/messaging-service';
import { ChannelMultiplexer, ForwardingChannel } from '@theia/core/lib/common/message-rpc/channel';
import { Uint8ArrayReadBuffer, Uint8ArrayWriteBuffer } from '@theia/core/lib/common/message-rpc/uint8-array-message-buffer';
import { isWindows } from '@theia/core/lib/common/os';
import { Container } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { TerminalBackendContribution } from './terminal-backend-contribution.js';

describe('Terminal Backend Contribution', function (): void {

    this.timeout(10000);
    let server: http.Server | https.Server;
    let shellTerminalServer: IShellTerminalServer;
    let container: Container;
    let taskTerminalProcessFactory: TaskTerminalProcessFactory;
    let processManager: ProcessManager;

    // `BackendApplication` installs listeners on these events as it is constructed. They are removed after each
    // test, so that the fixtures of the suite do not pile them up (and trigger `MaxListenersExceededWarning`).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type AnyListener = (...args: any[]) => void;
    const listenedEmitters: [NodeJS.EventEmitter, string][] = [
        ...['SIGINT', 'SIGTERM', 'SIGPIPE', 'exit', 'uncaughtException'].map(event => [process, event] as [NodeJS.EventEmitter, string]),
        [process.stdout, 'error'],
        [process.stderr, 'error']
    ];
    let listenersBefore: AnyListener[][];

    beforeEach(async () => {
        listenersBefore = listenedEmitters.map(([emitter, event]) => emitter.listeners(event) as AnyListener[]);
        container = createTerminalTestContainer();
        const application = container.get(BackendApplication);
        shellTerminalServer = container.get(IShellTerminalServer);
        taskTerminalProcessFactory = container.get(TaskTerminalProcessFactory);
        processManager = container.get(ProcessManager);
        server = await application.start(3000, 'localhost');
    });

    afterEach(() => {
        const s = server;
        server = undefined!;
        shellTerminalServer = undefined!;
        taskTerminalProcessFactory = undefined!;
        processManager = undefined!;
        s.close();
        listenedEmitters.forEach(([emitter, event], index) => {
            for (const listener of emitter.listeners(event) as AnyListener[]) {
                if (!listenersBefore[index].includes(listener)) {
                    emitter.removeListener(event, listener);
                }
            }
        });
    });

    it('is data received from the terminal ws server', async () => {
        const terminalId = await shellTerminalServer.create({});
        await new Promise<void>((resolve, reject) => {
            const path = `${terminalsPath}/${terminalId}`;
            const { connectionProvider } = new TestWebSocketChannelSetup({ server, path });

            connectionProvider.listen(path, (path2, channel) => {
                channel.onError(reject);
                channel.onClose(event => reject(new Error(`channel is closed with '${event.code}' code and '${event.reason}' reason`)));
                if (path2 === path) {
                    resolve();
                    channel.close();
                }
            }, false);

        });
    });

    interface TerminalChannel {
        messages: string[],
        /** The sizes that follow the output in the first message. */
        dimensions: { index: number, cols: number, rows: number }[],
        channel: Channel,
        isClosed: () => boolean,
        /** The number of messages received when the channel closed, if it closed. */
        messagesWhenClosed: () => number | undefined
    }

    const terminalContribution = (): TerminalBackendContribution => container.getAll<MessagingService.Contribution>(MessagingService.Contribution)
        .find(candidate => candidate instanceof TerminalBackendContribution)! as TerminalBackendContribution;

    /**
     * Connects to the backend over a transport that delivers synchronously, so that the acknowledgement of an open
     * arrives before `open` returns, with the handler that the terminal contribution registers. Returns a function that
     * opens a channel to a terminal on the connection. The frontend listens to the channel once `open` resolves, as
     * `ServiceConnectionProvider` does. The channel is closed as soon as it opens or as its first message arrives if
     * asked to, and `onFirstMessage` is called as the first message arrives. The function resolves with the messages
     * received once the backend had the time to write the output buffered so far, or at once for a channel closed as it opens.
     */
    const connect = (): (terminalId: number, close?: 'on-open' | 'on-first-message', onFirstMessage?: () => void) => Promise<TerminalChannel> => {
        let channelHandler: ((params: MessagingService.PathParams, channel: Channel) => void) | undefined;
        terminalContribution().configure({
            registerChannelHandler: (path, handler) => {
                channelHandler = handler;
            },
            registerConnectionHandler: () => { }
        });
        const pipeEnd = (deliver: (data: Uint8Array) => void): ForwardingChannel => new ForwardingChannel('pipe', () => { }, () => {
            const writeBuffer = new Uint8ArrayWriteBuffer();
            writeBuffer.onCommit(deliver);
            return writeBuffer;
        });
        const frontendEnd: ForwardingChannel = pipeEnd(data => backendEnd.onMessageEmitter.fire(() => new Uint8ArrayReadBuffer(data)));
        const backendEnd: ForwardingChannel = pipeEnd(data => frontendEnd.onMessageEmitter.fire(() => new Uint8ArrayReadBuffer(data)));
        new ChannelMultiplexer(backendEnd).onDidOpenChannel(({ id, channel: opened }) => channelHandler!({ id: id.split('/').pop()! }, opened));
        const frontend = new ChannelMultiplexer(frontendEnd);

        return async (terminalId, close, onFirstMessage) => {
            const channel = await frontend.open(`${terminalsPath}/${terminalId}`);
            const messages: string[] = [];
            const dimensions: { index: number, cols: number, rows: number }[] = [];
            channel.onMessage(e => {
                const message = e();
                messages.push(message.readString());
                if (messages.length === 1) {
                    for (let count = message.readUint32(); count > 0; count--) {
                        dimensions.push({ index: message.readUint32(), cols: message.readUint32(), rows: message.readUint32() });
                    }
                    if (close === 'on-first-message') {
                        channel.close();
                    }
                    onFirstMessage?.();
                }
            });
            let messagesWhenClosed: number | undefined;
            channel.onClose(() => messagesWhenClosed = messages.length);
            if (close === 'on-open') {
                channel.close();
            } else {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            return { messages, dimensions, channel, isClosed: () => messagesWhenClosed !== undefined, messagesWhenClosed: () => messagesWhenClosed };
        };
    };

    const connectToTerminal = (terminalId: number): Promise<TerminalChannel> => connect()(terminalId);

    // ConPTY on Windows writes control sequences and a window title of its own around the output, so only the written
    // characters are counted. They are characters that a path on Windows cannot contain.
    const countWritten = (output: string): number => output.split('*').length - 1;

    it('sends the output buffered before the connection in one message', async () => {
        const outputLength = 300000;
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await terminalServer.create({
            command: process.execPath,
            args: ['-e', `process.stdout.write('*'.repeat(${outputLength})); setTimeout(() => { }, 10000);`]
        });
        try {
            const terminal = container.get(ProcessManager).get(terminalId) as TerminalProcess;
            await new Promise<void>(resolve => {
                let written = 0;
                terminal.outputStream.on('data', (chunk: string) => {
                    written += countWritten(chunk);
                    if (written >= outputLength) {
                        resolve();
                    }
                });
            });
            const { messages, channel } = await connectToTerminal(terminalId);
            channel.close();
            expect(messages).to.have.lengthOf(1);
            expect(countWritten(messages[0])).to.equal(outputLength);
        } finally {
            await terminalServer.close(terminalId);
        }
    });

    it('sends an empty first message when no output is buffered before the connection', async function (): Promise<void> {
        if (isWindows) {
            // ConPTY writes the output that sets up the screen as soon as the terminal starts.
            this.skip();
        }
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await terminalServer.create({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => { }, 10000);']
        });
        try {
            const { messages, channel } = await connectToTerminal(terminalId);
            channel.close();
            expect(messages).to.deep.equal(['']);
        } finally {
            await terminalServer.close(terminalId);
        }
    });

    it('sends the sizes that the output buffered before the connection was produced for', async function (): Promise<void> {
        if (isWindows) {
            // ConPTY writes output of its own when the terminal is resized.
            this.skip();
        }
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await terminalServer.create({
            command: process.execPath,
            args: ['-e', "process.stdout.write('*'.repeat(10)); process.stdout.on('resize', () => process.stdout.write('#'.repeat(5))); setTimeout(() => { }, 10000);"],
            options: { cols: 120, rows: 30 }
        });
        try {
            const terminal = container.get(ProcessManager).get(terminalId) as TerminalProcess;
            let written = '';
            let onWritten = (): void => { };
            terminal.outputStream.on('data', (chunk: string) => {
                written += chunk;
                onWritten();
            });
            const writtenUpTo = (end: string): Promise<void> => new Promise<void>(resolve => {
                onWritten = () => {
                    if (written.endsWith(end)) {
                        resolve();
                    }
                };
                onWritten();
            });
            await writtenUpTo('*'.repeat(10));
            await terminalServer.resize(terminalId, 100, 30);
            await writtenUpTo('#'.repeat(5));

            const { messages, dimensions, channel } = await connectToTerminal(terminalId);
            channel.close();
            expect(messages).to.deep.equal(['*'.repeat(10) + '#'.repeat(5)]);
            expect(dimensions).to.deep.equal([{ index: 0, cols: 120, rows: 30 }, { index: 10, cols: 100, rows: 30 }]);
        } finally {
            await terminalServer.close(terminalId);
        }
    });

    it('closes the channel to a terminal that is gone', async () => {
        const { messages, isClosed } = await connectToTerminal(-2);
        expect(messages).to.be.empty;
        expect(isClosed()).to.be.true;
    });

    /** Creates a terminal that writes `*` as it starts and `#` when it is resized, and waits for the `*`. */
    const createResizeReportingTerminal = async (terminalServer: ITerminalServer): Promise<number> => {
        const terminalId = await terminalServer.create({
            command: process.execPath,
            args: ['-e', "process.stdout.write('*'); process.stdout.on('resize', () => process.stdout.write('#')); setTimeout(() => { }, 10000);"]
        });
        const terminal = container.get(ProcessManager).get(terminalId) as TerminalProcess;
        await new Promise<void>(resolve => terminal.outputStream.on('data', (chunk: string) => {
            if (chunk.includes('*')) {
                resolve();
            }
        }));
        return terminalId;
    };

    it('sends the output that follows once to a channel reopened after the last one closed as its first message arrived', async function (): Promise<void> {
        if (isWindows) {
            // ConPTY writes output of its own when the terminal is resized.
            this.skip();
        }
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await createResizeReportingTerminal(terminalServer);
        try {
            const open = connect();
            await open(terminalId, 'on-first-message');
            const { messages, channel } = await open(terminalId);
            await terminalServer.resize(terminalId, 100, 30);
            await new Promise(resolve => setTimeout(resolve, 200));
            channel.close();
            expect(messages.join('')).to.equal('*#');
        } finally {
            await terminalServer.close(terminalId);
        }
    });

    it('does not close a channel reopened to a terminal after the last one, to the terminal not found, closed', async function (): Promise<void> {
        if (isWindows) {
            // ConPTY writes the output that sets up the screen as soon as the terminal starts.
            this.skip();
        }
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await createResizeReportingTerminal(terminalServer);
        const get = processManager.get.bind(processManager);
        let found = false;
        processManager.get = (id: number) => found ? get(id) : undefined;
        try {
            const open = connect();
            await open(terminalId, 'on-open');
            found = true;
            const { messages, channel, isClosed } = await open(terminalId);
            expect(isClosed()).to.be.false;
            expect(messages).to.deep.equal(['*']);
            channel.close();
        } finally {
            delete (processManager as Partial<ProcessManager>).get;
            await terminalServer.close(terminalId);
        }
    });

    it('logs a failure to send the output of a terminal', async () => {
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await terminalServer.create({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => { }, 10000);']
        });
        const terminal = container.get(ProcessManager).get(terminalId) as TerminalProcess;
        terminal.createOutputStream = () => {
            throw new Error('test failure');
        };
        const logger = (terminalContribution() as unknown as { logger: ILogger }).logger;
        const logged: unknown[][] = [];
        logger.error = async (...args: unknown[]) => {
            logged.push(args);
        };
        const unhandled: unknown[] = [];
        const onUnhandledRejection = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandledRejection);
        try {
            await connectToTerminal(terminalId);
            expect(unhandled).to.be.empty;
            expect(logged).to.have.lengthOf(1);
            expect((logged[0][1] as Error).message).to.equal('test failure');
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
            delete (logger as Partial<ILogger>).error;
            await terminalServer.close(terminalId);
        }
    });

    it('releases what it acquired and closes the channel when it fails to send the output of a terminal', async () => {
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await terminalServer.create({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => { }, 10000);']
        });
        const terminal = container.get(ProcessManager).get(terminalId) as TerminalProcess;
        const streams: Readable[] = [];
        const createOutputStream = terminal.createOutputStream.bind(terminal);
        terminal.createOutputStream = () => {
            const stream = createOutputStream();
            streams.push(stream);
            return stream;
        };
        let closeListeners = 0;
        const onClose = terminal.onClose;
        Object.defineProperty(terminal, 'onClose', {
            configurable: true,
            value: (listener: () => void) => {
                const disposable = onClose(listener);
                closeListeners++;
                return { dispose: () => { closeListeners--; disposable.dispose(); } };
            }
        });
        terminal.getOutputDimensions = () => {
            throw new Error('test failure');
        };
        const logger = (terminalContribution() as unknown as { logger: ILogger }).logger;
        const logged: unknown[][] = [];
        logger.error = async (...args: unknown[]) => {
            logged.push(args);
        };
        try {
            const { isClosed } = await connectToTerminal(terminalId);
            expect(logged).to.have.lengthOf(1);
            expect((logged[0][1] as Error).message).to.equal('test failure');
            expect(isClosed()).to.be.true;
            expect(streams).to.have.lengthOf(1);
            expect(streams[0].destroyed).to.be.true;
            expect(closeListeners).to.equal(0);
        } finally {
            delete (logger as Partial<ILogger>).error;
            await terminalServer.close(terminalId);
        }
    });

    it('sends the output that a terminal writes as it closes while the first message is received, then closes the channel', async () => {
        const terminalServer = container.get<ITerminalServer>(ITerminalServer);
        const terminalId = await createResizeReportingTerminal(terminalServer);
        const terminal = container.get(ProcessManager).get(terminalId) as TerminalProcess;
        try {
            const { messages, messagesWhenClosed } = await connect()(terminalId, undefined, () => {
                // the process writes its last output and closes as the frontend receives the first message
                const internals = terminal as unknown as { ringBuffer: MultiRingBuffer, emitOnClose(code?: number): void };
                internals.ringBuffer.enq('last');
                internals.emitOnClose(0);
            });
            expect(messages[0]).to.contain('*');
            expect(messages.slice(1)).to.deep.equal(['last']);
            expect(messagesWhenClosed()).to.equal(2);
        } finally {
            await terminalServer.close(terminalId);
        }
    });

    it('preserves the terminal output when the channel is opened after the process is closed but before it is unregistered', async () => {
        const marker = 'THEIA_OUTPUT_MARKER';
        const term = await startTaskTerminalProcess({ command: 'echo', args: [marker] });
        await waitForProcessClose(term);

        // The exited task terminal is still registered, so it can be attached (see #9409)
        await shellTerminalServer.attach(term.id);
        expect(processManager.get(term.id)).to.not.be.undefined;

        const data = await openTerminalChannel(term.id, async () => {
            // The frontend calls onAttachAttempted only once the channel is open (see #18346);
            // only then the exited task terminal is unregistered.
            await shellTerminalServer.onAttachAttempted(term.id);
            expect(processManager.get(term.id)).to.be.undefined;
        });
        expect(data).to.contain(marker);
    });

    async function startTaskTerminalProcess(options: TerminalProcessOptions): Promise<TaskTerminalProcess> {
        const term = taskTerminalProcessFactory(options);
        await new Promise<void>(resolve => term.onStart(() => resolve()));
        return term;
    }

    function waitForProcessClose(process: Process): Promise<void> {
        if (process.closed) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => process.onClose(() => resolve()));
    }

    /**
     * Opens a terminal channel and returns the received data once the channel is closed.
     * The onOpen callback runs as soon as the channel is open.
     */
    function openTerminalChannel(
        terminalId: number,
        onOpen?: (channel: Channel) => void | Promise<void>
    ): Promise<string> {
        return new Promise((resolve, reject) => {
            const path = `${terminalsPath}/${terminalId}`;
            const { connectionProvider } = new TestWebSocketChannelSetup({ server, path });
            const data: string[] = [];

            connectionProvider.listen(path, (_path, channel) => {
                channel.onError(reject);

                channel.onClose(() => onOpenPromise.then(() => resolve(data.join(''))));

                channel.onMessage(e => {
                    data.push(e().readString());
                });

                const onOpenPromise = onOpen
                    ? Promise.resolve()
                        .then(() => onOpen(channel))
                        .catch(err => {
                            channel.close();
                            reject(err);
                        })
                    : Promise.resolve();
            }, false);
        });
    }
});
