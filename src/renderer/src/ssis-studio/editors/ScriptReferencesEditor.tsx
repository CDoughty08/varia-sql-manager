// Reusable Calm Pro NuGet Package (ID + Version + Trusted-Mode Verify + Add) and Shared C# Library (.csproj)
// reference manager for ScriptTaskEditor and ScriptComponentEditor.
import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  SsisScriptVerifyNuGetResult,
  SsisSolutionCSharpLibraryView
} from '../../../../shared/ssis-studio/script-lang'
import type {
  SsisScriptNuGetPackageRef,
  SsisScriptSharedLibraryRef,
  SsisScriptTier
} from '../../../../shared/ssis-studio/scripts'
import Icon from '../../Icon'

export interface ScriptReferencesEditorProps {
  readonly projectId?: string
  readonly packageId: string
  readonly trusted: boolean
  readonly tier: SsisScriptTier
  readonly isLinked?: boolean
  readonly sharedUsageSummary?: string
  readonly packages: readonly SsisScriptNuGetPackageRef[]
  readonly sharedLibraries: readonly SsisScriptSharedLibraryRef[]
  readonly onChangePackages: (next: readonly SsisScriptNuGetPackageRef[]) => void
  readonly onChangeSharedLibraries: (next: readonly SsisScriptSharedLibraryRef[]) => void
  readonly readOnly?: boolean
  readonly compact?: boolean
}

const NUGET_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,126}[A-Za-z0-9])?$/
const NUGET_VER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.+-]{0,62}[A-Za-z0-9])?$/

export function validateNuGetPackageInput(id: string, version: string): string | null {
  const trimmedId = id.trim()
  const trimmedVer = version.trim()
  if (!trimmedId) return 'Enter a NuGet Package ID.'
  if (!NUGET_ID_RE.test(trimmedId) || trimmedId.includes('..')) {
    return 'Package ID must contain only letters, digits, dots, hyphens, or underscores (no consecutive dots).'
  }
  if (!trimmedVer) return 'Enter a NuGet package version.'
  if (!NUGET_VER_RE.test(trimmedVer) || trimmedVer.includes('..')) {
    return 'Package version must be a valid NuGet version string (e.g. 13.0.3 or 2.0.0-beta.1).'
  }
  return null
}

function normalizeLibPath(p: string): string {
  return p.replaceAll('\\', '/').trim().toLowerCase()
}

type VerifyBannerState =
  | { readonly tone: 'ok' | 'warn' | 'err'; readonly message: string; readonly suggestedVersion?: string }
  | null

function formatVerifyOutcome(
  result: SsisScriptVerifyNuGetResult,
  tier: SsisScriptTier
): VerifyBannerState {
  if (!result.ok || !result.exists) {
    const baseMsg = result.error
      || (result.code === 'VERSION_NOT_FOUND'
        ? `Version "${result.version}" of "${result.packageId}" was not found on nuget.org.`
        : result.code === 'NOT_FOUND'
          ? `Package "${result.packageId}" was not found on nuget.org.`
          : `Could not verify ${result.packageId} ${result.version}.`)
    return {
      tone: 'err',
      message: result.latestStableVersion
        ? `${baseMsg} Latest stable: ${result.latestStableVersion}.`
        : baseMsg,
      ...(result.latestStableVersion ? { suggestedVersion: result.latestStableVersion } : {})
    }
  }

  const tfmLabel = result.targetFrameworks.length > 0
    ? result.targetFrameworks.join(', ')
    : 'any / unspecified'

  const tierMismatch =
    (tier === 'tierA' && result.tierACompatible === false)
    || (tier === 'tierB' && result.tierBCompatible === false)

  if (tierMismatch || result.warning) {
    const compatNote = tierMismatch
      ? (tier === 'tierA'
          ? 'Does not declare net472/netstandard2.0 compatibility for Tier A.'
          : 'Does not declare modern .NET compatibility for Tier B.')
      : ''
    const parts = [
      `Found ${result.packageId} ${result.version} (TFMs: ${tfmLabel}).`,
      compatNote,
      result.warning ?? ''
    ].filter(Boolean)
    return { tone: 'warn', message: parts.join(' ') }
  }

  return {
    tone: 'ok',
    message: `Verified ${result.packageId} ${result.version} on nuget.org · TFMs: ${tfmLabel}.`
  }
}

export default function ScriptReferencesEditor({
  projectId,
  packageId,
  trusted,
  tier,
  isLinked = false,
  sharedUsageSummary,
  packages,
  sharedLibraries,
  onChangePackages,
  onChangeSharedLibraries,
  readOnly = false,
  compact = false
}: ScriptReferencesEditorProps) {
  const [pkgId, setPkgId] = useState('')
  const [pkgVersion, setPkgVersion] = useState('')
  const [inputError, setInputError] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [verifyBanner, setVerifyBanner] = useState<VerifyBannerState>(null)

  const [solutionLibs, setSolutionLibs] = useState<readonly SsisSolutionCSharpLibraryView[]>([])
  const [libsLoading, setLibsLoading] = useState(false)
  const [libsError, setLibsError] = useState('')
  const [selectedLibPath, setSelectedLibPath] = useState('')

  const loadLibraries = useCallback(async () => {
    const api = window.varia?.ssisStudio?.listSolutionCSharpLibraries
    if (!api) return
    setLibsLoading(true)
    setLibsError('')
    try {
      const res = await api(projectId ? { projectId } : { packageId })
      if (res.ok) {
        setSolutionLibs(res.value.libraries)
      } else {
        setLibsError(res.error)
      }
    } catch (err) {
      setLibsError(err instanceof Error ? err.message : 'Could not enumerate solution C# libraries.')
    } finally {
      setLibsLoading(false)
    }
  }, [projectId, packageId])

  useEffect(() => {
    void loadLibraries()
  }, [loadLibraries])

  const linkedLibKeys = useMemo(
    () => new Set(sharedLibraries.map(l => normalizeLibPath(l.path))),
    [sharedLibraries]
  )

  const availableLibraries = useMemo(
    () => solutionLibs.filter(lib => !linkedLibKeys.has(normalizeLibPath(lib.relativePath))),
    [solutionLibs, linkedLibKeys]
  )

  useEffect(() => {
    if (availableLibraries.length === 0) {
      setSelectedLibPath('')
    } else if (!availableLibraries.some(lib => lib.relativePath === selectedLibPath)) {
      setSelectedLibPath(availableLibraries[0]!.relativePath)
    }
  }, [availableLibraries, selectedLibPath])

  const handleVerify = async () => {
    if (readOnly || !trusted || verifying) return
    const validationError = validateNuGetPackageInput(pkgId, pkgVersion)
    if (validationError) {
      setInputError(validationError)
      setVerifyBanner(null)
      return
    }
    setInputError('')
    const api = window.varia?.ssisStudio?.verifyNuGetPackage
    if (!api) {
      setVerifyBanner({ tone: 'warn', message: 'NuGet verification is unavailable in this environment; you can still add the package offline.' })
      return
    }
    setVerifying(true)
    setVerifyBanner(null)
    try {
      const id = pkgId.trim()
      const version = pkgVersion.trim()
      const res = await api(projectId
        ? { projectId, packageId: id, version }
        : { ssisPackageId: packageId, packageId: id, version })
      if (!res.ok) {
        setVerifyBanner({ tone: 'err', message: res.error })
      } else {
        setVerifyBanner(formatVerifyOutcome(res.value, tier))
      }
    } catch (err) {
      setVerifyBanner({ tone: 'err', message: err instanceof Error ? err.message : 'NuGet verification failed.' })
    } finally {
      setVerifying(false)
    }
  }

  const handleAddNuGet = () => {
    if (readOnly) return
    const validationError = validateNuGetPackageInput(pkgId, pkgVersion)
    if (validationError) {
      setInputError(validationError)
      return
    }
    setInputError('')
    const id = pkgId.trim()
    const version = pkgVersion.trim()
    const existingIdx = packages.findIndex(p => p.id.toLowerCase() === id.toLowerCase())
    const next = existingIdx >= 0
      ? packages.map((p, idx) => idx === existingIdx ? { id, version } : p)
      : [...packages, { id, version }]
    onChangePackages(next)
    setPkgId('')
    setPkgVersion('')
    setVerifyBanner(null)
  }

  const handleRemoveNuGet = (id: string) => {
    if (readOnly) return
    onChangePackages(packages.filter(p => p.id.toLowerCase() !== id.toLowerCase()))
  }

  const handleLinkLibrary = () => {
    if (readOnly || !selectedLibPath) return
    const chosen = availableLibraries.find(lib => lib.relativePath === selectedLibPath)
    if (!chosen) return
    const ref: SsisScriptSharedLibraryRef = {
      path: chosen.relativePath,
      ...(chosen.targetFramework ? { targetFramework: chosen.targetFramework } : {})
    }
    onChangeSharedLibraries([...sharedLibraries, ref])
  }

  const handleRemoveLibrary = (path: string) => {
    if (readOnly) return
    const key = normalizeLibPath(path)
    onChangeSharedLibraries(sharedLibraries.filter(lib => normalizeLibPath(lib.path) !== key))
  }

  const totalCount = packages.length + sharedLibraries.length

  return <div className={`ssis-ref-shell${compact ? ' is-compact' : ''}`}>
    {isLinked && <div className="ssis-ed-banner warn" role="status">
      <Icon name="link" />
      <span>
        This script is linked from <code>shared-scripts/</code>
        {sharedUsageSummary ? ` (${sharedUsageSummary})` : ''}. Reference changes apply to every package linked to this shared script.
      </span>
    </div>}

    <div className="ssis-ref-nuget-bar">
      <div className="ssis-ref-nuget-head">
        <strong>Add NuGet Package Reference</strong>
        <span className="ssis-ed-hint">
          {trusted
            ? 'Offline entry works anytime · Verify checks nuget.org (Trusted Mode)'
            : 'Restricted Mode: Verify is disabled; offline ID + Version entry still works.'}
        </span>
      </div>
      <div className="ssis-ref-nuget-row">
        <input
          type="text"
          className="ui-field ssis-ed-mono"
          aria-label="NuGet Package ID"
          data-ssis-non-dirty="true"
          disabled={readOnly}
          maxLength={128}
          placeholder="Package ID (e.g. CsvHelper)"
          value={pkgId}
          onChange={event => {
            setPkgId(event.target.value)
            if (inputError) setInputError('')
            if (verifyBanner) setVerifyBanner(null)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              handleAddNuGet()
            }
          }}
        />
        <input
          type="text"
          className="ui-field ssis-ed-mono"
          aria-label="NuGet Package Version"
          data-ssis-non-dirty="true"
          disabled={readOnly}
          maxLength={64}
          placeholder="Version (e.g. 33.0.1)"
          value={pkgVersion}
          onChange={event => {
            setPkgVersion(event.target.value)
            if (inputError) setInputError('')
            if (verifyBanner) setVerifyBanner(null)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              handleAddNuGet()
            }
          }}
        />
        <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={readOnly || !trusted || verifying || !pkgId.trim() || !pkgVersion.trim()}
          title={!trusted
            ? 'Trust this workspace to verify packages against nuget.org (you can still add packages offline)'
            : 'Verify package version and target frameworks against nuget.org'}
          onClick={() => { void handleVerify() }}
        >
          <Icon name={verifying ? 'loading' : 'check'} />
          <span>{verifying ? 'Verifying…' : 'Verify'}</span>
        </button>
        <button
          type="button"
          className="ui-button primary"
          disabled={readOnly || !pkgId.trim() || !pkgVersion.trim()}
          onClick={handleAddNuGet}
        >
          <Icon name="add" />
          <span>Add</span>
        </button>
      </div>

      {inputError && <div className="ssis-ref-verify-banner err" role="alert">
        <Icon name="error" />
        <span>{inputError}</span>
      </div>}

      {verifyBanner && <div className={`ssis-ref-verify-banner ${verifyBanner.tone}`} role={verifyBanner.tone === 'err' ? 'alert' : 'status'}>
        <Icon name={verifyBanner.tone === 'ok' ? 'check' : verifyBanner.tone === 'warn' ? 'warning' : 'error'} />
        <span className="ssis-ed-grow">{verifyBanner.message}</span>
        {verifyBanner.suggestedVersion && !readOnly && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          onClick={() => {
            setPkgVersion(verifyBanner.suggestedVersion!)
            setVerifyBanner(null)
          }}
        >
          Use {verifyBanner.suggestedVersion}
        </button>}
      </div>}
    </div>

    <div className="ssis-ref-lib-bar">
      <label className="ssis-ed-field ssis-ed-grow">
        <span className="ssis-ed-label">Link Shared C# Library (.csproj)</span>
        <select
          className="ui-field ssis-ed-mono"
          aria-label="Shared C# Library project"
          data-ssis-non-dirty="true"
          disabled={readOnly || libsLoading || availableLibraries.length === 0}
          value={selectedLibPath}
          onChange={event => setSelectedLibPath(event.target.value)}
        >
          {availableLibraries.length === 0 ? (
            <option value="">
              {libsLoading
                ? 'Scanning solution for C# libraries…'
                : solutionLibs.length > 0
                  ? 'All discovered solution C# libraries are already linked'
                  : 'No .csproj class libraries found in solution'}
            </option>
          ) : availableLibraries.map(lib => (
            <option key={lib.relativePath} value={lib.relativePath}>
              {lib.relativePath}{lib.targetFramework ? ` (${lib.targetFramework})` : ''}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={readOnly || !selectedLibPath}
        onClick={handleLinkLibrary}
      >
        <Icon name="add" />
        <span>Link Library</span>
      </button>
      <button
        type="button"
        className="ui-button icon-button"
        aria-label="Refresh solution C# libraries"
        title="Refresh solution C# libraries"
        disabled={libsLoading}
        onClick={() => { void loadLibraries() }}
      >
        <Icon name={libsLoading ? 'loading' : 'refresh'} />
      </button>
    </div>

    {libsError && <div className="ssis-ed-banner warn" role="status">
      <Icon name="warning" />
      <span>{libsError}</span>
    </div>}

    <div className="ssis-ed-table-wrap">
      <table className="ssis-ed-table ssis-ref-table" aria-label="Active script references">
        <colgroup>
          <col style={{ width: '92px' }} />
          <col />
          <col style={{ width: '116px' }} />
          <col style={{ width: '172px' }} />
          <col style={{ width: '54px' }} />
        </colgroup>
        <thead>
          <tr>
            <th>Type</th>
            <th>Package ID / Solution Path</th>
            <th>Version / TFM</th>
            <th>Delivery</th>
            <th aria-label="Remove" />
          </tr>
        </thead>
        <tbody>
          {totalCount === 0 ? <tr>
            <td colSpan={5} className="ssis-ed-empty-cell">
              No external references configured. Add a NuGet package or link a Shared C# Library above.
            </td>
          </tr> : <>
            {packages.map(pkg => <tr key={`nuget:${pkg.id.toLowerCase()}`}>
              <td><span className="ssis-pill accent">NuGet</span></td>
              <td className="ssis-ed-mono ssis-script-ed-trunc" title={pkg.id}>{pkg.id}</td>
              <td className="ssis-ed-mono ssis-script-ed-trunc" title={pkg.version}>{pkg.version}</td>
              <td>
                <span
                  className="ssis-pill neutral"
                  title="Resolved during Build Script / Build Proxy via dotnet restore"
                >
                  Build-time · dotnet restore
                </span>
              </td>
              <td className="ssis-ed-actions-cell">
                <button
                  type="button"
                  className="ui-button icon-button"
                  aria-label={`Remove NuGet package ${pkg.id}`}
                  disabled={readOnly}
                  onClick={() => handleRemoveNuGet(pkg.id)}
                >
                  <Icon name="trash" />
                </button>
              </td>
            </tr>)}
            {sharedLibraries.map(lib => <tr key={`lib:${normalizeLibPath(lib.path)}`}>
              <td><span className="ssis-pill info">Shared Lib</span></td>
              <td className="ssis-ed-mono ssis-script-ed-trunc" title={lib.path}>{lib.path}</td>
              <td className="ssis-ed-mono ssis-script-ed-trunc" title={lib.targetFramework || 'Auto'}>
                {lib.targetFramework || 'Auto'}
              </td>
              <td>
                <span
                  className="ssis-pill ok"
                  title="Loaded live into Roslyn AdhocWorkspace with F12 Go-to-Definition"
                >
                  Roslyn F12 Linked
                </span>
              </td>
              <td className="ssis-ed-actions-cell">
                <button
                  type="button"
                  className="ui-button icon-button"
                  aria-label={`Remove shared library ${lib.path}`}
                  disabled={readOnly}
                  onClick={() => handleRemoveLibrary(lib.path)}
                >
                  <Icon name="trash" />
                </button>
              </td>
            </tr>)}
          </>}
        </tbody>
      </table>
    </div>
  </div>
}
