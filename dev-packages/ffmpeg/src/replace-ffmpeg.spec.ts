// *****************************************************************************
// Copyright (C) 2026 Alex Kysil.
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

import electronGet = require('@electron/get');
import fs = require('fs-extra');
import os = require('os');
import path = require('path');
import unzipper = require('unzipper');
import { Readable } from 'stream';
import { expect } from 'chai';
import * as sinon from 'sinon';
import { ffmpegNameAndLocation } from './ffmpeg';
import { replaceFfmpeg } from './replace-ffmpeg';

describe('replaceFfmpeg', () => {

    const { name: ffmpegName } = ffmpegNameAndLocation();
    let tempDir: string;
    let electronDist: string;
    let ffmpegPath: string;
    let downloadArtifact: sinon.SinonStub;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'theia-ffmpeg-'));
        electronDist = path.join(tempDir, 'dist');
        ffmpegPath = path.join(electronDist, ffmpegName);
        await fs.outputFile(path.join(electronDist, 'version'), '1.2.3');
        await fs.outputFile(ffmpegPath, 'proprietary');
        sinon.stub(os, 'tmpdir').returns(tempDir);
        sinon.stub(console, 'warn');
        // The downloaded archive holds the library of the architecture the build runs on.
        downloadArtifact = sinon.stub(electronGet, 'downloadArtifact').callsFake(async () => `ffmpeg-${process.arch}.zip`);
        sinon.stub(unzipper.Open, 'file').callsFake(async (zipPath: string) => ({
            files: [{ path: ffmpegName, stream: () => Readable.from([`library of ${zipPath}`]) }]
        }) as unknown as unzipper.CentralDirectory);
    });

    afterEach(async () => {
        sinon.restore();
        await fs.remove(tempDir);
    });

    it('does not reuse the library cached for another architecture', async () => {
        sinon.stub(process, 'arch').value('arm64');
        await replaceFfmpeg({ electronDist, ffmpegPath });
        expect(await fs.readFile(ffmpegPath, 'utf8')).to.equal('library of ffmpeg-arm64.zip');

        await fs.outputFile(ffmpegPath, 'proprietary');
        sinon.stub(process, 'arch').value('x64');
        await replaceFfmpeg({ electronDist, ffmpegPath });
        expect(downloadArtifact.callCount).to.equal(2);
        expect(await fs.readFile(ffmpegPath, 'utf8')).to.equal('library of ffmpeg-x64.zip');
    });

    it('reuses the library cached for the same architecture', async () => {
        sinon.stub(process, 'arch').value('x64');
        await replaceFfmpeg({ electronDist, ffmpegPath });
        await fs.outputFile(ffmpegPath, 'proprietary');
        await replaceFfmpeg({ electronDist, ffmpegPath });
        expect(downloadArtifact.callCount).to.equal(1);
        expect(await fs.readFile(ffmpegPath, 'utf8')).to.equal('library of ffmpeg-x64.zip');
    });
});
