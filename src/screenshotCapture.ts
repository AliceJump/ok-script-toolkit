import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { tr } from './localization';
import { resolveProjectDir } from './projectConfig';
import { ScreenshotWorker } from './screenshotWorker';

let captureWorker: ScreenshotWorker | undefined;
let captureWorkerKey = '';

export function disposeCaptureWorker(): void {
  captureWorker?.dispose();
  captureWorker = undefined;
}

let captureLogger: (message: string) => void = () => {};

export function setCaptureLogger(logger: (message: string) => void): void {
  captureLogger = logger;
}

/** 窗口配置（从项目 config.py 的 windows 子字典提取） */
export interface WindowConfig {
  exe?: string[];
  title?: string;
  title_is_regex?: boolean;
  title_regex_flags?: number;
  /** False when a declared title or its regex flags cannot be read statically. */
  title_resolved?: boolean;
  hwnd_class?: string;
  top_hwnd_class?: string;
  /**
   * `config.py` 的 `template_matching.coco_feature_json` —— **运行时模板库**路径
   * （ok 框架自己也是读这一项）。相对项目根或绝对路径，原样返回、不做归一化。
   * 见 `cocoFeaturePathPure.ts` 的说明：它和素材面板的 `<模板目录>/coco_annotations.json`
   * 是两个不同的文件。
   */
  cocoFeatureJson?: string;
  /** Files that selected the current config, including custom modules and wrappers. */
  configSourcePaths?: string[];
  /** Split runtime source. Explicit null disables the main project's source. */
  templateFolder?: string | null;
  templateFolderDeclared?: boolean;
  /** False when static analysis cannot determine the main Split source. */
  templateFolderResolved?: boolean;
  /** Project template tab's enum module path, without a required .py suffix. */
  labelEnumRelativePath?: string;
}

/** probe_window_config.py 返回结构 */
interface ProbeWindowConfigResult {
  ok: boolean;
  error?: string;
  error_code?: string;
  config_path?: string;
  config_source_paths?: string[];
  exe?: string[];
  title?: string;
  title_is_regex?: boolean;
  title_regex_flags?: number;
  title_resolved?: boolean;
  hwnd_class?: string;
  top_hwnd_class?: string;
  coco_feature_json?: string | null;
  template_folder?: string | null;
  template_folder_declared?: boolean;
  template_folder_resolved?: boolean;
  label_enum_relative_path?: string | null;
}

function windowConfigFromProbe(parsed: ProbeWindowConfigResult | undefined): WindowConfig | undefined {
  if (parsed?.error_code === 'CONFIG_RESOLUTION_FAILED') {
    throw Object.assign(new Error(parsed.error || parsed.error_code), { code: parsed.error_code });
  }
  if (!parsed?.ok) return undefined;
  return {
    exe: parsed.exe,
    title: parsed.title,
    title_is_regex: parsed.title_is_regex,
    title_regex_flags: parsed.title_regex_flags,
    title_resolved: parsed.title_resolved,
    hwnd_class: parsed.hwnd_class,
    top_hwnd_class: parsed.top_hwnd_class,
    configSourcePaths: parsed.config_source_paths,
    cocoFeatureJson: parsed.coco_feature_json ?? undefined,
    templateFolder: parsed.template_folder,
    templateFolderDeclared: parsed.template_folder_declared === true,
    templateFolderResolved: parsed.template_folder_resolved !== false,
    labelEnumRelativePath: parsed.label_enum_relative_path ?? undefined,
  };
}

function getCaptureWorker(pythonPath: string, scriptPath: string, projectDir = ''): ScreenshotWorker {
  const key = JSON.stringify([pythonPath, scriptPath, projectDir]);
  if (!captureWorker || captureWorkerKey !== key) {
    disposeCaptureWorker();
    captureWorkerKey = key;
    captureWorker = new ScreenshotWorker(pythonPath, scriptPath, projectDir, captureLogger);
  }
  return captureWorker;
}

/** 读取 okScriptToolkit 扩展配置中的项目路径和 Python 解释器 */
export function getProjectConfig(): { projectDir: string; pythonPath: string } {
  const cfg = vscode.workspace.getConfiguration('okScriptToolkit');
  // 项目根解析统一走 projectConfig.resolveProjectDir()：这里原先复制了一份与
  // taskLauncher.resolveProjectContext() 相同的逻辑，两处容易漂移。
  const projectDir = resolveProjectDir();
  const python = cfg.get<string>('okScriptPython') || '';
  let pythonPath = python;
  if (!pythonPath) {
    const venvPy = path.join(projectDir, '.venv', 'Scripts', 'python.exe');
    pythonPath = fs.existsSync(venvPy) ? venvPy : 'python';
  }
  return { projectDir, pythonPath };
}

/** 读取项目 config.py 的窗口匹配配置（通过 Python AST 解析，不导入模块）。 */
export async function probeWindowConfig(projectDir: string, pythonPath: string, mode: 'capture' | 'templates' = 'capture'): Promise<WindowConfig | undefined> {
  const scriptPath = path.join(path.dirname(__dirname), 'python', 'probe_window_config.py');
  if (!fs.existsSync(scriptPath)) return undefined;
  try {
    const result = await new Promise<{ stdout: string; error: Error | null }>((resolve) => {
      execFile(pythonPath, [scriptPath, projectDir, ...(mode === 'templates' ? ['--templates-only'] : [])], {
        timeout: 10000,
        encoding: 'utf-8',
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout) => {
        resolve({ stdout: stdout || '', error });
      });
    });
    // 取最后一行 JSON
    const lines = result.stdout.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let parsed: ProbeWindowConfigResult;
      try {
        parsed = JSON.parse(lines[i]) as ProbeWindowConfigResult;
      } catch { continue; /* 跳过非 JSON 行，不吞掉结构化配置错误 */ }
      if (result.error && parsed?.error_code !== 'CONFIG_RESOLUTION_FAILED') return undefined;
      return windowConfigFromProbe(parsed);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'CONFIG_RESOLUTION_FAILED') throw error;
    // Python 不可用或普通脚本失败仍保留既有探测回退。
  }
  return undefined;
}

export type CaptureOutcome =
  | { ok: true }
  | { ok: false; reason: 'noScript' | 'cancelled' | 'failed'; error?: string };

/** 面板显示或执行器就绪时后台预热；失败只写日志，不影响任务或弹出输入框。 */
export async function prewarmScreenshotCapture(expectedProjectDir?: string, expectedPythonPath?: string): Promise<void> {
  try {
    const { projectDir, pythonPath } = getProjectConfig();
    if (!projectDir || !fs.existsSync(projectDir)
      || (expectedProjectDir !== undefined && expectedProjectDir !== projectDir)
      || (expectedPythonPath !== undefined && expectedPythonPath !== pythonPath)) return;
    const script = path.join(path.dirname(__dirname), 'python', 'capture_game_window.py');
    if (!fs.existsSync(script)) return;
    const method = vscode.workspace.getConfiguration('okScriptToolkit').get<string>('captureMethod') || 'auto';
    const started = Date.now();
    const frameReady = await getCaptureWorker(pythonPath, script, projectDir).prewarm(method);
    captureLogger(`[capture] warmup_ms=${Date.now() - started} frame_ready=${frameReady}`);
  } catch (error) {
    captureLogger(`[capture] warmup failed: ${String(error)}`);
  }
}

/**
 * 捕获游戏窗口到指定文件。
 *
 * 流程与标注管理面板的截图一致：优先从项目 config.py 自动读取窗口匹配信息，
 * 未声明配置或没有主窗口目标时让用户输入窗口标题正则（取消则返回 cancelled）；
 * 已声明但缺失或无法确定的配置必须先修复，不能改用手输目标绕过。
 * 只负责把图片写到 outputPath，落库/入库由调用方处理。
 */
export async function captureGameWindow(outputPath: string, methodOverride?: string): Promise<CaptureOutcome> {
  const started = Date.now();
  const { projectDir, pythonPath } = getProjectConfig();
  const captureScript = path.join(path.dirname(__dirname), 'python', 'capture_game_window.py');
  if (!fs.existsSync(captureScript)) return { ok: false, reason: 'noScript' };
  let windowConfig: WindowConfig | undefined;
  if (projectDir) {
    try {
      windowConfig = windowConfigFromProbe(await getCaptureWorker(pythonPath, captureScript, projectDir).probe() as ProbeWindowConfigResult);
    } catch (error) {
      captureLogger(`[capture] probe failed: ${String(error)}`);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: 'failed', error: (error as NodeJS.ErrnoException)?.code === 'CONFIG_RESOLUTION_FAILED'
        ? tr('The declared project configuration could not be resolved: {error}', { error: message }) : message };
    }
    captureLogger(`[capture] probe_ms=${Date.now() - started}`);
  }
  if (windowConfig?.title_resolved === false) {
    return { ok: false, reason: 'failed', error: tr('The configured window title or regex flags could not be determined statically. Use a literal title and static regex flags in config.py before connecting or taking screenshots.') };
  }

  let titleRegex: string | undefined;
  let titleIsRegex = false;
  let titleRegexFlags: number | undefined;
  let titleResolved = windowConfig?.title_resolved;
  let exeNames: string[] | undefined;
  let hwndClass: string | undefined;
  let topHwndClass: string | undefined;
  let targetSource: 'project' | 'manual' = 'project';

  const hasTitle = typeof windowConfig?.title === 'string'
    && (windowConfig.title.length > 0 || windowConfig.title_is_regex === true);
  if (windowConfig && (windowConfig.exe?.length || hasTitle || windowConfig.hwnd_class)) {
    exeNames = windowConfig.exe;
    titleRegex = windowConfig.title;
    titleIsRegex = windowConfig.title_is_regex === true;
    titleRegexFlags = windowConfig.title_regex_flags;
    hwndClass = windowConfig.hwnd_class;
    topHwndClass = windowConfig.top_hwnd_class;
    const desc = [
      exeNames ? `exe: ${exeNames.join(', ')}` : '',
      titleRegex ? `title: ${titleRegex}` : '',
      hwndClass ? `class: ${hwndClass}` : '',
      topHwndClass ? `top_class: ${topHwndClass}` : '',
    ].filter(Boolean).join(' | ');
    void vscode.window.showInformationMessage(tr('Auto-detected window config: {config}', { config: desc }));
  } else {
    titleRegex = await vscode.window.showInputBox({
      prompt: tr('Enter the game window title pattern (regex)'),
      placeHolder: tr('For example: EndField|Unity'),
      validateInput: value => value.trim() ? undefined : tr('Enter a non-empty window title pattern.'),
    });
    if (titleRegex === undefined) return { ok: false, reason: 'cancelled' };
    if (!titleRegex.trim()) {
      return { ok: false, reason: 'failed', error: tr('Enter a non-empty window title pattern.') };
    }
    targetSource = 'manual';
    titleIsRegex = true;
    titleRegexFlags = 0;
    titleResolved = true;
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const windowConfigJson = (exeNames?.length || hwndClass || topHwndClass || typeof titleRegex === 'string')
    ? JSON.stringify({
      exe: exeNames,
      title: titleRegex,
      title_is_regex: typeof titleRegex === 'string' ? titleIsRegex : undefined,
      title_regex_flags: typeof titleRegex === 'string' ? titleRegexFlags : undefined,
      title_resolved: titleResolved,
      target_source: targetSource,
      hwnd_class: hwndClass,
      top_hwnd_class: topHwndClass,
    })
    : undefined;

  return runCaptureScript(captureScript, outputPath, titleRegex, windowConfigJson, pythonPath, projectDir || undefined, methodOverride);
}

function runCaptureScript(
  scriptPath: string,
  outputPath: string,
  titlePattern: string | undefined,
  configJson?: string,
  pythonPath = 'python',
  projectDir?: string,
  methodOverride?: string,
): Promise<CaptureOutcome> {
  const method = methodOverride
    || vscode.workspace.getConfiguration('okScriptToolkit').get<string>('captureMethod')
    || 'auto';
  const worker = getCaptureWorker(pythonPath, scriptPath, projectDir);
  const started = Date.now();
  const windowConfig = configJson
    ? JSON.parse(configJson)
    : { title: titlePattern, title_is_regex: Boolean(titlePattern), title_regex_flags: 0, title_resolved: true, target_source: 'manual' };
  return worker.capture(outputPath, windowConfig, method).then((): CaptureOutcome => {
    captureLogger(`[capture] request_ms=${Date.now() - started}`);
    if (!fs.existsSync(outputPath)) {
      return { ok: false, reason: 'failed', error: tr('Screenshot failed: file not created') };
    }
    return { ok: true };
  }, (error: NodeJS.ErrnoException): CaptureOutcome => {
    captureLogger(`[capture] ${error.message}`);
    return { ok: false, reason: 'failed', error: error.code === 'CONFIG_RESOLUTION_FAILED'
      ? tr('The declared project configuration could not be resolved: {error}', { error: error.message })
      : error.message === 'WINDOW_TITLE_UNRESOLVED'
        ? tr('The configured window title or regex flags could not be determined statically. Use a literal title and static regex flags in config.py before connecting or taking screenshots.') : error.message };
  });
}
