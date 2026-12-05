// Single TypeScript mirror of backend/Directory.Build.props (drift-guarded by tests/backend-tfm.test.ts).
// Erasable TypeScript (zero runtime imports) so both Electron bundles and Node scripts can import it directly.
export const variaNetTargetFramework = 'net11.0'
export const variaScriptSdkTargetFramework = variaNetTargetFramework
export const variaTierATargetFramework = 'net472'

/** Derives a human-readable .NET display label from a modern TFM (e.g. 'net11.0' -> '.NET 11'). */
export function formatDotNetTfmLabel(tfm: string): string {
  const match = /^net(\d+)\.0$/i.exec(tfm.trim())
  return match ? `.NET ${match[1]}` : tfm
}

export const variaScriptSdkDisplayName = formatDotNetTfmLabel(variaScriptSdkTargetFramework)
