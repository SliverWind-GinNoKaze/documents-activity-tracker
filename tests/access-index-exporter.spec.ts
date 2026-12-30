import { expect, it } from 'bun:test';
import { Script } from 'node:vm';
import type { AccessIndexExporter } from '../src/services/AccessIndexExporter';

it('unchanged access index skips reading history, while new revisions, file edits and manual refresh still run', async () => {
  const build = await Bun.build({
    entrypoints: ['src/services/AccessIndexExporter.ts'], target: 'node', format: 'cjs',
    external: ['obsidian'], write: false,
  });
  const artifact = build.outputs[0];
  if (!artifact) throw new Error('Failed to bundle access index test');
  class File {
    path = '71-AppData/AccessIndex/访问记录.md';
    stat = { mtime: 1, ctime: 1, size: 20 };
  }
  const box = { exports: {} as { AccessIndexExporter: typeof AccessIndexExporter } };
  const load = (id: string) => {
    if (id !== 'obsidian') throw new Error('Unexpected import: ' + id);
    return { TFile: File, parseYaml: JSON.parse, stringifyYaml: JSON.stringify };
  };
  new Script(await artifact.text()).runInNewContext({ require: load, module: box, exports: box.exports });
  let reads = 0;
  let revision = 1;
  const file = new File();
  const app = {
    vault: {
      getAbstractFileByPath: () => file,
      process: async (_file: File, update: (text: string) => string) => update('---\n{"records":[]}\n---\n'),
    },
  };
  const exporter = new box.exports.AccessIndexExporter(app as never, () => {
    reads++;
    return {};
  }, () => revision);
  await exporter.export();
  await exporter.export();
  expect(reads).toBe(1);
  revision++;
  await exporter.export();
  expect(reads).toBe(2);
  file.stat.mtime++;
  await exporter.export();
  expect(reads).toBe(3);
  await exporter.export(true);
  expect(reads).toBe(4);
  exporter.invalidate();
  await exporter.export();
  expect(reads).toBe(5);
  exporter.stop();
  await exporter.export(true);
  expect(reads).toBe(5);
});
