#!/usr/bin/env node
import { CutroomBackend } from './adapter.js';

function getFlag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

const cmd = process.argv[2] ?? 'summary';
const backend = new CutroomBackend({
  projectPath: getFlag('--project'),
  forceHeadless: process.argv.includes('--headless'),
});

async function main() {
  switch (cmd) {
    case 'mode':
      console.log(JSON.stringify(backend.getMode(), null, 2));
      break;
    case 'summary':
      console.log(JSON.stringify({ mode: backend.getMode(), summary: await backend.invoke('project_summary') }, null, 2));
      break;
    case 'audit':
      console.log(JSON.stringify(await backend.invoke('audit_timeline'), null, 2));
      break;
    case 'schema':
      console.log(JSON.stringify(await backend.invoke('command_schema', { query: process.argv[3] }), null, 2));
      break;
    case 'import': {
      const file = process.argv[3];
      if (!file) throw new Error('Usage: cutroom import <media-path>');
      console.log(JSON.stringify(await backend.invoke('import_media', { path: file }), null, 2));
      break;
    }
    case 'exec': {
      const raw = process.argv[3];
      if (!raw) throw new Error('Usage: cutroom exec \'<command-or-array-json>\' [--dry-run]');
      const parsed = JSON.parse(raw);
      const commands = Array.isArray(parsed) ? parsed : [parsed];
      console.log(JSON.stringify(await backend.invoke('dispatch_commands', { commands, dryRun: process.argv.includes('--dry-run') }), null, 2));
      break;
    }
    case 'analyze': {
      const assetId = process.argv[3];
      if (!assetId) throw new Error('Usage: cutroom analyze <assetId>');
      console.log(JSON.stringify(await backend.invoke('analyze_media', { assetId }), null, 2));
      break;
    }
    case 'inspect': {
      const mode = (getFlag('--mode') as 'single' | 'contact-sheet' | 'effect-diff') ?? 'contact-sheet';
      const count = Number(getFlag('--count') ?? 6);
      console.log(JSON.stringify(await backend.invoke('inspect_frames', { mode, count }), null, 2));
      break;
    }
    case 'export': {
      const outputPath = getFlag('--out');
      const exportSrt = process.argv.includes('--srt');
      console.log(JSON.stringify(await backend.invoke('export_project', { outputPath, exportSrt }), null, 2));
      break;
    }
    default:
      console.log(`Cutroom CLI
Usage:
  cutroom mode
  cutroom summary [--project file]
  cutroom schema [query]
  cutroom import <media-path>
  cutroom analyze <assetId>
  cutroom exec '<json-command-or-array>' [--dry-run]
  cutroom inspect [--mode contact-sheet|single|effect-diff] [--count 6]
  cutroom audit
  cutroom export [--out path.mp4] [--srt]`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
