import * as vscode from 'vscode';
import { captureTemplateScreenshotInBackground } from './backgroundScreenshot';
import { activate as activateCore, deactivate as deactivateCore } from './extension';
import { GlobalScreenshotHotkey } from './globalScreenshotHotkey';
import { isSupportedProject, resolveProjectDir } from './projectConfig';
import { getProjectConfig } from './screenshotCapture';
import { repaintAllAssetGalleries } from './templateAssetPanel';

const WALKTHROUGH_ID = 'okScriptToolkit.getStarted';
const PROJECT_READY_CONTEXT = 'okScriptToolkit.projectReady';

export function activate(context: vscode.ExtensionContext): void {
  activateCore(context);

  const globalScreenshotHotkey = new GlobalScreenshotHotkey(
    context.extensionPath,
    () => getProjectConfig().pythonPath,
    () => {
      void captureTemplateScreenshotInBackground().then((captured) => {
        if (captured) repaintAllAssetGalleries();
      });
    },
  );

  const updateProjectReady = () => vscode.commands.executeCommand(
    'setContext',
    PROJECT_READY_CONTEXT,
    isSupportedProject(resolveProjectDir()),
  );

  let configWatcherDisposables: vscode.Disposable[] = [];

  const disposeConfigWatchers = () => {
    for (const disposable of configWatcherDisposables) disposable.dispose();
    configWatcherDisposables = [];
  };

  const addConfigWatcher = (pattern: string | vscode.RelativePattern) => {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    configWatcherDisposables.push(
      watcher,
      watcher.onDidCreate(() => { void updateProjectReady(); }),
      watcher.onDidDelete(() => { void updateProjectReady(); }),
      watcher.onDidChange(() => { void updateProjectReady(); }),
    );
  };

  const bindConfigWatchers = () => {
    disposeConfigWatchers();

    // Workspace globs keep automatic project detection responsive.
    // Entry imports can select any local Python module or package. Creation,
    // deletion and changes must all refresh the gate, including custom names.
    addConfigWatcher('**/*.py');

    // A configured project may live outside the open workspace. String globs only
    // watch workspace folders, so bind additional RelativePatterns to that directory.
    const configuredPath = vscode.workspace
      .getConfiguration('okScriptToolkit')
      .get<string>('okScriptProjectPath')
      ?.trim();
    if (configuredPath) {
      const configuredProjectDir = resolveProjectDir();
      if (configuredProjectDir) {
        addConfigWatcher(new vscode.RelativePattern(configuredProjectDir, '**/*.py'));
      }
    }
  };

  bindConfigWatchers();

  context.subscriptions.push(
    vscode.commands.registerCommand('okScriptToolkit.openGettingStarted', () => {
      const walkthrough = `${context.extension.id}#${WALKTHROUGH_ID}`;
      return vscode.commands.executeCommand('workbench.action.openWalkthrough', walkthrough);
    }),
    vscode.commands.registerCommand('okScriptToolkit.openResourcePublisher', () => {
      return vscode.commands.executeCommand('okScriptToolkit.openTemplateAssets');
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      bindConfigWatchers();
      void updateProjectReady();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('okScriptToolkit.okScriptProjectPath')) {
        bindConfigWatchers();
        void updateProjectReady();
      }
    }),
    new vscode.Disposable(disposeConfigWatchers),
    globalScreenshotHotkey,
  );

  void updateProjectReady();
}

export function deactivate(): void {
  deactivateCore();
}
