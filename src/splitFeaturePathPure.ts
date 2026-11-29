import * as path from 'path';

/** The framework always adds custom-script assets; a declared main path replaces only its default. */
export function resolveSplitFeatureFolders(
  rootDir: string,
  fromConfigPy?: string | null,
  declared = false,
): { main?: string; custom: string } {
  const configured = declared ? fromConfigPy : 'assets/templates';
  return {
    main: configured ? path.resolve(rootDir, configured) : undefined,
    custom: path.resolve(rootDir, 'ok_tasks/assets/templates'),
  };
}
