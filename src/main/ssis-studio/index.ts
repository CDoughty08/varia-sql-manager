export { SsisStudioSessionService, type SsisBackendClient, type SsisHostLifecycleClient, type SsisStudioSessionDeps } from './session'
export { promptExternalProjectAuthorization, registerSsisStudioIpc, type SsisStudioIpcDeps } from './ipc'
export {
  SsisScriptEditorHost,
  registerSsisScriptLangIpc,
  type SsisScriptBackendClient,
  type SsisScriptEditorHostDeps,
  type SsisScriptLangIpcDeps
} from './script-lang-ipc'
export {
  ScriptBuildRunner,
  buildCompileArgs,
  buildHardenedMsBuildFlags,
  buildRestoreArgs,
  buildScrubbedBuildEnv,
  killProcessTree,
  parseMsBuildDiagnostics,
  type ScriptBuildCommandSpec,
  type ScriptBuildRunnerOptions
} from './script-build-runner'
