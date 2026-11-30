import * as fs from 'fs';
import * as path from 'path';

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** Inspect imports without executing a project or requiring its interpreter to be ready. */
function importedConfigModules(source: string): string[] {
  // Erase comments and literals before matching statements, retaining line boundaries.
  // A docstring containing an example import must not turn an unrelated project on.
  const code = source.replace(
    /"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|#[^\r\n]*/g,
    value => value.replace(/[^\r\n]/g, ' '),
  ).replace(/\\\r?\n/g, ' ');
  const modules: string[] = [];
  const identifier = '[\\p{L}_][\\p{L}\\p{N}_]*';
  const moduleName = `${identifier}(?:[\\t ]*\\.[\\t ]*${identifier})*`;
  const from = new RegExp(`(?:^|[:;\\n])[\\t ]*from(?:[\\t ]+|(?=\\.))\\.*[\\t ]*(${moduleName})[\\t ]+import(?:[\\t ]+|(?=\\())(\\([^)]*\\)|[^;\\n]+)`, 'gu');
  for (const match of code.matchAll(from)) {
    const names = match[2].replace(/^\(|\)$/g, '').split(',');
    if (names.some(name => new RegExp(`^\\s*config(?:\\s+as\\s+${identifier})?\\s*$`, 'u').test(name))) {
      modules.push(match[1].replace(/[\t ]/g, ''));
    }
  }
  const direct = /(?:^|[:;\n])[\t ]*import[\t ]+([^;\n]+)/g;
  for (const match of code.matchAll(direct)) {
    for (const item of match[1].split(',')) {
      const name = item.trim().split(/\s+as\s+/)[0].replace(/[\t ]/g, '');
      if (new RegExp(`^${moduleName}$`, 'u').test(name) && (name === 'config' || name.endsWith('.config'))) {
        modules.push(name);
      }
    }
  }
  return modules;
}

/** Static UI gate matching the module/package locations supported by the Python probes. */
export function hasProjectConfig(projectDir: string): boolean {
  if (!projectDir) return false;
  try { if (!fs.statSync(projectDir).isDirectory()) return false; } catch { return false; }
  const defaults = ['src/config.py', 'config.py', 'src/config/__init__.py', 'config/__init__.py'];
  if (defaults.some(file => isFile(path.join(projectDir, file)))) return true;
  for (const entry of ['main.py', 'run.py', 'run_task.py']) {
    let source: string;
    try { source = fs.readFileSync(path.join(projectDir, entry), 'utf8'); } catch { continue; }
    for (const module of importedConfigModules(source)) {
      const base = path.join(projectDir, ...module.split('.'));
      if ([path.join(base, 'config.py'), `${base}.py`, path.join(base, 'config', '__init__.py'), path.join(base, '__init__.py')].some(isFile)) {
        return true;
      }
    }
  }
  return false;
}
