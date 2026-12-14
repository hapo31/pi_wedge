import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { StudioCloudReports } from '../src/adapters/studio-cloud.js';

it('requests a fresh snapshot per serial and rejects cross-device, malformed or missing cloud replies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-'));
  const path = join(directory, 'status.sock');
  const requests: string[] = [];
  const server = createServer({ allowHalfOpen: true }, (client) => {
    let serial = '';
    client.setEncoding('utf8');
    client.on('data', (chunk) => {
      serial += chunk;
    });
    client.on('end', () => {
      requests.push(serial);
      if (serial === 'missing') return client.end();
      if (serial === 'oversize') return client.end(' '.repeat(65537));
      client.end(
        JSON.stringify({
          serial: serial === 'wrong' ? 'other' : serial,
          print: {
            gcode_state: serial === 'invalid' ? null : 'IDLE',
            ams: { ams_exist_bits: '1' },
          },
        }),
      );
    });
  });
  const read = (serial: string) => new StudioCloudReports(path, serial, 1000).readReport();
  try {
    server.listen(path);
    await once(server, 'listening');
    await expect(read('mini')).resolves.toEqual({
      gcode_state: 'IDLE',
      ams: { ams_exist_bits: '1' },
    });
    await expect(read('p2s')).resolves.toMatchObject({ gcode_state: 'IDLE' });
    for (const id of ['wrong', 'missing', 'invalid', 'oversize']) {
      await expect(read(id)).rejects.toMatchObject({ code: 'printer_status_unavailable' });
    }
    expect(requests).toEqual(['mini', 'p2s', 'wrong', 'missing', 'invalid', 'oversize']);
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
  await expect(read('mini')).rejects.toMatchObject({ code: 'printer_status_unavailable' });
});
