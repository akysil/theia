// *****************************************************************************
// Copyright (C) 2017 TypeFox and others.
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

import { injectable, inject, named } from '@theia/core/shared/inversify';
import { DisposableCollection, ILogger } from '@theia/core/lib/common';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { TerminalProcess, ProcessManager } from '@theia/process/lib/node';
import { terminalsPath } from '../common/terminal-protocol.js';
import { MessagingService } from '@theia/core/lib/node/messaging/messaging-service';
import { StringBufferingStream } from './buffering-stream.js';

@injectable()
export class TerminalBackendContribution implements MessagingService.Contribution {
    protected readonly decoder = new TextDecoder('utf-8');

    @inject(ProcessManager)
    protected readonly processManager: ProcessManager;

    @inject(ILogger) @named('terminal:TerminalBackendContribution')
    protected readonly logger: ILogger;

    configure(service: MessagingService): void {
        service.registerChannelHandler(`${terminalsPath}/:id`, (params: { id: string }, channel) => {
            const id = parseInt(params.id, 10);
            const termProcess = this.processManager.get(id);
            if (termProcess instanceof TerminalProcess) {
                // Create a RPC connection to the terminal process
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                channel.onMessage(e => {
                    termProcess.write(e().readString());
                });
            }

            // Write on the channel only once the frontend listens to it: over a transport that delivers synchronously,
            // the frontend gets the acknowledgement of the open, and what follows it, before its handler is called.
            let channelClosed = false;
            const toDisposeOnChannelClose = channel.onClose(() => channelClosed = true);
            this.untilFrontendListens().then(() => {
                toDisposeOnChannelClose.dispose();
                if (channelClosed) {
                    // a channel opened on the same path since then is not this one's to write on or close
                    return;
                }
                if (termProcess instanceof TerminalProcess) {
                    this.sendOutput(termProcess, channel);
                } else {
                    // the process is gone, so nothing will be written on the channel
                    channel.close();
                }
            }).catch(error => this.logger.error(`Failed to connect to terminal ${id}.`, error));
        });
    }

    /**
     * Resolves in a later task than the one that opens a channel, once the frontend's handler of the channel is called.
     */
    protected untilFrontendListens(): Promise<void> {
        return new Promise(resolve => setTimeout(resolve));
    }

    /**
     * Sends the output of the terminal process on the channel: the output buffered so far, then the output that follows.
     */
    protected sendOutput(termProcess: TerminalProcess, channel: Channel): void {
        // Releases what is acquired below once the channel closes, or once sending the output fails.
        const toDispose = new DisposableCollection();
        let channelClosed = false;
        const onChannelClosed = (): void => {
            channelClosed = true;
            toDispose.dispose();
        };
        // Closing the channel on this side does not fire this event, so `closeChannel` releases what is acquired then.
        toDispose.push(channel.onClose(onChannelClosed));
        const closeChannel = (): void => {
            onChannelClosed();
            channel.close();
        };
        try {
            const output = termProcess.createOutputStream();
            toDispose.push(output);
            const buffer = new StringBufferingStream();
            toDispose.push(buffer);
            buffer.onData(chunk => {
                channel.getWriteBuffer().writeString(chunk).commit();
            });

            const termProcessCloseHandler = () => {
                // Data may still be waiting to be read from the output stream;
                // pull it out before flushing so nothing is lost when the channel closes.
                // eslint-disable-next-line no-null/no-null
                while (output.read() !== null) { };
                buffer.flush();
                closeChannel();
            };
            // The close event may have already fired, in which case no listener can catch it anymore.
            if (!termProcess.closed) {
                toDispose.push(termProcess.onClose(termProcessCloseHandler));
            }

            // Send the output buffered so far in one message, ahead of the output that follows, so that
            // the frontend can replay all of it at the sizes it was produced for before it resizes the terminal.
            // The message is sent even when nothing is buffered, as the frontend fits the terminal after it.
            // The sizes follow the output in the message, each with the index in the output from which it applies.
            let history = '';
            for (let chunk = output.read(); typeof chunk === 'string'; chunk = output.read()) {
                history += chunk;
            }
            const dimensions = termProcess.getOutputDimensions(history.length);
            // Forward the output that follows from now on, so that the close handler delivers the output
            // that the process writes before it closes, even when it closes as the first message is received.
            output.on('data', chunk => {
                buffer.push(chunk);
            });
            const message = channel.getWriteBuffer().writeString(history).writeUint32(dimensions.length);
            for (const { index, cols, rows } of dimensions) {
                message.writeUint32(index).writeUint32(cols).writeUint32(rows);
            }
            message.commit();
            if (channelClosed) {
                // the frontend closed the channel, or the process closed, as the message was received
                return;
            }

            // If the process had already closed, run the close handler right away:
            // it delivers the buffered output and closes the channel.
            if (termProcess.closed) {
                termProcessCloseHandler();
            }
        } catch (error) {
            if (!channelClosed) {
                closeChannel();
            }
            throw error;
        }
    }
}
