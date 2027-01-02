import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { pageTitle } from '../../../shared/page-title'
import {
  buildSsisConnectionString,
  classifySsisConnectionKind,
  connectionKindLabel,
  connectionSecretSlotOwnerId,
  defaultCreationNameForKind,
  isMsOleDbSql19,
  sanitizeSsisConnectionString,
  ssisConnectionExpressionProperties,
  ssisConnectionKinds,
  type SsisConnectionKind,
  type SsisConnectionManagerView,
  type SsisConnectionParsedFields,
  type SsisConnectionScope,
  type SsisPropertyExpressionView,
  type SsisSaveConnectionManagerInput,
  type SsisTestConnectionInput,
  type SsisTestConnectionResult
} from '../../../shared/ssis-studio/connections'
import type { SsisPackageNode, SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import { getExpressionEditorHook, openExpressionEditor } from '../../../shared/ssis-studio/expression-hook'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { useKeepFocus } from '../dialogs/keep-focus'
import DialogFooter from '../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'
import { saveFailureText } from './services/changed-files'
import TrustBanner from './TrustBanner'

export interface ConnectionManagerEditorProps {
  readonly mode: 'create' | 'edit'
  readonly project: SsisProjectSummary
  readonly isStandalone?: boolean
  readonly standalonePackage?: SsisPackageNode
  readonly initialScope?: SsisConnectionScope
  readonly initialPackageId?: string
  readonly initialConnection?: SsisConnectionManagerView
  readonly trusted: boolean
  readonly onSave: (input: SsisSaveConnectionManagerInput, pendingPassword?: string) => Promise<void>
  readonly onTest: (input: SsisTestConnectionInput, pendingPassword?: string) => Promise<SsisTestConnectionResult>
  readonly onDiscardDraftSecret?: (projectId: string, ownerId: string) => void
  readonly onTrustWorkspace?: (projectId?: string) => Promise<void>
  readonly onClose: () => void
}

function supportsPasswordForKind(kind: SsisConnectionKind): boolean {
  return kind === 'oledb' || kind === 'adonet' || kind === 'custom'
}

/**
 * Calm Pro modal editor for SSIS Connection Managers (OLE DB, ADO.NET, Flat File, HTTP, SMTP, File, Excel, Custom).
 * Enforces write-only password entry (routed strictly via `ssisStudio.setSecret`), parameterized `fx` property
 * expression chips wired to PR 2A's `expression-hook.ts`, and Workspace-Trust-gated Test Connection.
 */
export default function ConnectionManagerEditor({
  mode,
  project,
  isStandalone = false,
  standalonePackage,
  initialScope,
  initialPackageId,
  initialConnection,
  trusted,
  onSave,
  onTest,
  onDiscardDraftSecret,
  onTrustWorkspace,
  onClose
}: ConnectionManagerEditorProps) {
  const packages = useMemo<readonly SsisPackageNode[]>(
    () => (isStandalone && standalonePackage ? [standalonePackage] : project.packages),
    [isStandalone, standalonePackage, project.packages]
  )

  const initialKind: SsisConnectionKind = initialConnection
    ? initialConnection.kind
    : 'oledb'
  const initialFields: SsisConnectionParsedFields = initialConnection
    ? initialConnection.parsedFields
    : {
        server: '',
        database: '',
        provider: 'MSOLEDBSQL.1',
        integratedSecurity: true,
        encrypt: true,
        trustServerCertificate: false
      }

  const [scope, setScope] = useState<SsisConnectionScope>(
    isStandalone ? 'package' : (initialConnection?.scope ?? initialScope ?? 'project')
  )
  const [packageId, setPackageId] = useState<string>(() =>
    initialConnection?.packageId ?? packages.find(pkg => pkg.id === initialPackageId)?.id ?? packages[0]?.id ?? ''
  )
  const targetPackage = packages.find(pkg => pkg.id === packageId)
  const [kind, setKind] = useState<SsisConnectionKind>(initialKind)
  const [customCreationName, setCustomCreationName] = useState<string>(
    initialConnection?.creationName ?? defaultCreationNameForKind(initialKind)
  )
  const [name, setName] = useState<string>(initialConnection?.name ?? '')
  const [description, setDescription] = useState<string>(initialConnection?.description ?? '')
  const [delayValidation, setDelayValidation] = useState<boolean>(initialConnection?.delayValidation ?? false)
  const [retainSameConnection, setRetainSameConnection] = useState<boolean>(initialConnection?.retainSameConnection ?? false)

  // Structured non-secret fields
  // In edit mode, preserve omitted Integrated Security / TLS / timeout keywords instead of injecting SQL-Server defaults.
  const isEdit = mode === 'edit' && Boolean(initialConnection)
  const initialIntegratedSecurity = isEdit
    ? (initialFields.integratedSecurity ?? false)
    : (initialFields.integratedSecurity ?? (initialKind === 'oledb' || initialKind === 'adonet' ? !initialFields.userId : false))
  const [server, setServer] = useState<string>(initialFields.server ?? '')
  const [database, setDatabase] = useState<string>(initialFields.database ?? '')
  const [provider, setProvider] = useState<string>(initialFields.provider ?? (initialKind === 'excel' ? 'Microsoft.ACE.OLEDB.12.0' : 'MSOLEDBSQL.1'))
  const [integratedSecurity, setIntegratedSecurity] = useState<boolean>(initialIntegratedSecurity)
  const [userId, setUserId] = useState<string>(initialFields.userId ?? '')
  const [encrypt, setEncrypt] = useState<SsisConnectionParsedFields['encrypt']>(isEdit ? initialFields.encrypt : (initialFields.encrypt ?? true))
  const [trustServerCertificate, setTrustServerCertificate] = useState<boolean | undefined>(
    isEdit ? initialFields.trustServerCertificate : (initialFields.trustServerCertificate ?? false)
  )
  const [filePath, setFilePath] = useState<string>(initialFields.filePath ?? '')
  const [url, setUrl] = useState<string>(initialFields.url ?? '')
  const [smtpServer, setSmtpServer] = useState<string>(initialFields.smtpServer ?? '')
  const [useWindowsAuth, setUseWindowsAuth] = useState<boolean>(initialFields.useWindowsAuth ?? true)
  const [enableSsl, setEnableSsl] = useState<boolean>(initialFields.enableSsl ?? true)
  const [timeoutSeconds, setTimeoutSeconds] = useState<string>(
    initialFields.timeoutSeconds ? String(initialFields.timeoutSeconds) : (isEdit ? '' : '15')
  )
  const [rawOverride, setRawOverride] = useState<string>(
    initialKind === 'custom' ? (initialConnection?.sanitizedConnectionString ?? '') : ''
  )

  // Write-only password state: NEVER populated with a decrypted password.
  const [hadStoredPassword] = useState<boolean>(initialConnection?.hasPassword ?? false)
  const [passwordInput, setPasswordInput] = useState<string>('')
  const [showPassword, setShowPassword] = useState<boolean>(false)
  const [clearPassword, setClearPassword] = useState<boolean>(false)

  // Property expressions (fx)
  const [expressions, setExpressions] = useState<readonly SsisPropertyExpressionView[]>(
    initialConnection?.propertyExpressions ?? []
  )
  const [addingExpr, setAddingExpr] = useState<boolean>(false)
  const [newExprProp, setNewExprProp] = useState<string>('ConnectionString')
  const [newExprText, setNewExprText] = useState<string>('')

  const [testing, setTesting] = useState<boolean>(false)
  const [testResult, setTestResult] = useState<SsisTestConnectionResult | null>(null)
  // Main refuses a test in Restricted Mode; its answer no longer holds once the folder is trusted.
  useEffect(() => { if (trusted) setTestResult(result => result?.status === 'untrusted' ? null : result) }, [trusted])
  const [saving, setSaving] = useState<boolean>(false)
  const [error, setError] = useState<string>('')
  const [confirmDiscard, setConfirmDiscard] = useState<boolean>(false)

  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const nameRef = useRef<HTMLInputElement | null>(null)
  const [nameEl, setNameEl] = useState<HTMLInputElement | null>(null)
  const setNameInput = useCallback((el: HTMLInputElement | null) => {
    nameRef.current = el
    setNameEl(el)
  }, [])
  const aliveRef = useRef(true)
  // Always allocate an ephemeral draft slot so Test Connection + Cancel never mutates the live stored password.
  const [draftSlotId] = useState<string>(() =>
    connectionSecretSlotOwnerId(scope, `draft-${crypto.randomUUID()}`)
  )
  const stagedDraftSecretRef = useRef(false)
  const discardDraftRef = useRef(onDiscardDraftSecret)
  discardDraftRef.current = onDiscardDraftSecret

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (stagedDraftSecretRef.current) {
        stagedDraftSecretRef.current = false
        discardDraftRef.current?.(project.id, draftSlotId)
      }
    }
  }, [project.id, draftSlotId])

  useEffect(() => {
    nameEl?.focus()
  }, [nameEl])

  const effectiveCreationName = kind === 'custom'
    ? (customCreationName.trim() || 'OLEDB')
    : (initialConnection && initialConnection.kind === kind ? initialConnection.creationName : defaultCreationNameForKind(kind))

  const preservedBaseConnectionString = initialConnection && initialConnection.kind === kind
    ? initialConnection.sanitizedConnectionString
    : undefined

  const computedConnectionString = useMemo(() => {
    if (kind === 'custom') return sanitizeSsisConnectionString(rawOverride).sanitized
    const parsedTimeout = Number.parseInt(timeoutSeconds, 10)
    const fields: SsisConnectionParsedFields = {
      server: server.trim() || undefined,
      database: database.trim() || undefined,
      provider: provider.trim() || undefined,
      integratedSecurity,
      userId: userId.trim() || undefined,
      encrypt,
      trustServerCertificate,
      filePath: filePath.trim() || undefined,
      url: url.trim() || undefined,
      smtpServer: smtpServer.trim() || undefined,
      useWindowsAuth,
      enableSsl,
      timeoutSeconds: Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : undefined
    }
    return buildSsisConnectionString(kind, fields, preservedBaseConnectionString)
  }, [
    kind, rawOverride, server, database, provider, integratedSecurity, userId,
    encrypt, trustServerCertificate, filePath, url, smtpServer, useWindowsAuth, enableSsl, timeoutSeconds,
    preservedBaseConnectionString
  ])

  const [initialSnapshot] = useState(() => JSON.stringify({
    scope: isStandalone ? 'package' : (initialConnection?.scope ?? initialScope ?? 'project'),
    packageId,
    kind: initialKind,
    customCreationName: initialConnection?.creationName ?? defaultCreationNameForKind(initialKind),
    name: initialConnection?.name ?? '',
    description: initialConnection?.description ?? '',
    delayValidation: initialConnection?.delayValidation ?? false,
    retainSameConnection: initialConnection?.retainSameConnection ?? false,
    server: initialFields.server ?? '',
    database: initialFields.database ?? '',
    provider: initialFields.provider ?? (initialKind === 'excel' ? 'Microsoft.ACE.OLEDB.12.0' : 'MSOLEDBSQL.1'),
    integratedSecurity: initialIntegratedSecurity,
    userId: initialFields.userId ?? '',
    encrypt: isEdit ? initialFields.encrypt : (initialFields.encrypt ?? true),
    trustServerCertificate: isEdit ? initialFields.trustServerCertificate : (initialFields.trustServerCertificate ?? false),
    filePath: initialFields.filePath ?? '',
    url: initialFields.url ?? '',
    smtpServer: initialFields.smtpServer ?? '',
    useWindowsAuth: initialFields.useWindowsAuth ?? true,
    enableSsl: initialFields.enableSsl ?? true,
    timeoutSeconds: initialFields.timeoutSeconds ? String(initialFields.timeoutSeconds) : (isEdit ? '' : '15'),
    rawOverride: initialKind === 'custom' ? (initialConnection?.sanitizedConnectionString ?? '') : '',
    expressions: initialConnection?.propertyExpressions ?? []
  }))

  const isDirty = useMemo(() => {
    if (passwordInput.length > 0 || clearPassword) return true
    const currentSnapshot = JSON.stringify({
      scope,
      packageId,
      kind,
      customCreationName,
      name,
      description,
      delayValidation,
      retainSameConnection,
      server,
      database,
      provider,
      integratedSecurity,
      userId,
      encrypt,
      trustServerCertificate,
      filePath,
      url,
      smtpServer,
      useWindowsAuth,
      enableSsl,
      timeoutSeconds,
      rawOverride,
      expressions
    })
    return currentSnapshot !== initialSnapshot
  }, [
    initialSnapshot, scope, packageId, kind, customCreationName, name, description, delayValidation,
    retainSameConnection, server, database, provider, integratedSecurity, userId, encrypt,
    trustServerCertificate, filePath, url, smtpServer, useWindowsAuth, enableSsl, timeoutSeconds,
    rawOverride, expressions, passwordInput, clearPassword
  ])

  const close = () => {
    if (stagedDraftSecretRef.current) {
      stagedDraftSecretRef.current = false
      onDiscardDraftSecret?.(project.id, draftSlotId)
    }
    setPasswordInput('')
    setConfirmDiscard(false)
    onClose()
    returnFocusTo(returnFocus)
  }

  const requestClose = () => {
    if (saving) return
    if (isDirty) {
      setConfirmDiscard(true)
      return
    }
    close()
  }

  const handleKindChange = (nextKind: SsisConnectionKind) => {
    setKind(nextKind)
    if (!supportsPasswordForKind(nextKind)) {
      setPasswordInput('')
      setClearPassword(false)
    }
    if (nextKind === 'custom') {
      setCustomCreationName(effectiveCreationName)
      setRawOverride(computedConnectionString)
    } else if (nextKind === 'excel' && !provider.toLowerCase().includes('ace')) {
      setProvider('Microsoft.ACE.OLEDB.12.0')
    } else if (nextKind === 'oledb' && provider.toLowerCase().includes('ace')) {
      setProvider('MSOLEDBSQL.1')
    }
    setTestResult(null)
    setError('')
  }

  const handleOpenExpressionHook = async (propertyName: string, currentValue: string) => {
    const hook = getExpressionEditorHook()
    if (hook) {
      const res = await openExpressionEditor({
        projectId: project.id,
        ...(scope === 'package' && packageId ? { packageId } : {}),
        targetLabel: name.trim() || 'Connection Manager',
        propertyName,
        initialExpression: currentValue
      })
      if (!aliveRef.current || !res.accepted) return
      const trimmed = res.expression.trim()
      setExpressions(prev => {
        const filtered = prev.filter(item => item.name !== propertyName)
        return trimmed ? [...filtered, { name: propertyName, expression: trimmed }] : filtered
      })
      return
    }
    // Inline expression fallback before PR 2B Expression Editor modal is registered.
    setNewExprProp(propertyName)
    setNewExprText(currentValue)
    setAddingExpr(true)
  }

  const commitInlineExpression = () => {
    const prop = newExprProp.trim()
    const expr = newExprText.trim()
    if (!prop) return
    setExpressions(prev => {
      const filtered = prev.filter(item => item.name !== prop)
      return expr ? [...filtered, { name: prop, expression: expr }] : filtered
    })
    setAddingExpr(false)
    setNewExprText('')
  }

  const removeExpression = (propName: string) => {
    setExpressions(prev => prev.filter(item => item.name !== propName))
  }

  // Saving and testing disable the control that had focus.
  const [formElement, setFormElement] = useState<HTMLFormElement | null>(null)
  useKeepFocus(formElement, false)

  // The failure is under the last option, which the window shows only once it is scrolled there.
  const errorRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: 'nearest' }) }, [error])

  const unsupportedStrict = kind === 'oledb' && encrypt === 'strict' && !isMsOleDbSql19(provider)
  const strictError = 'Strict encryption requires MSOLEDBSQL19. Choose that provider or change Encrypt Connection (TLS).'

  const handleTest = async () => {
    if (testing || saving) return
    if (unsupportedStrict) return setError(strictError)
    setError('')
    setTesting(true)
    setTestResult(null)
    try {
      const parsedTimeout = Number.parseInt(timeoutSeconds, 10)
      const clampedTimeout = Number.isFinite(parsedTimeout) ? Math.min(60, Math.max(1, parsedTimeout)) : 15
      const hasTypedPassword = !clearPassword && passwordInput.length > 0
      if (hasTypedPassword) stagedDraftSecretRef.current = true
      const result = await onTest({
        projectId: project.id,
        scope,
        ...(scope === 'package' && packageId ? { packageId } : {}),
        ...(initialConnection ? { connectionManagerId: initialConnection.id } : {}),
        draft: {
          creationName: effectiveCreationName,
          connectionString: computedConnectionString,
          ...(hasTypedPassword ? { secretSlotOwnerId: draftSlotId } : {}),
          ...(clearPassword ? { clearPassword: true } : {})
        },
        timeoutSeconds: clampedTimeout
      }, hasTypedPassword ? passwordInput : undefined)
      if (!aliveRef.current) return
      setTestResult(result)
    } catch (err) {
      if (!aliveRef.current) return
      setTestResult({
        ok: false,
        status: 'failed',
        engine: 'none',
        elapsedMs: 0,
        message: err instanceof Error ? err.message : 'Connection test failed.'
      })
    } finally {
      if (aliveRef.current) setTesting(false)
    }
  }

  const handleSubmit = async () => {
    if (saving || testing) return
    if (unsupportedStrict) return setError(strictError)
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('Enter a name for the connection manager.')
      nameRef.current?.focus()
      return
    }
    if (scope === 'package' && !packageId) {
      setError('Select a target package for this package-scoped connection manager.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const hasTypedPassword = !clearPassword && passwordInput.length > 0
      if (hasTypedPassword) stagedDraftSecretRef.current = true
      await onSave({
        projectId: project.id,
        scope,
        ...(scope === 'package' ? { packageId } : {}),
        ...(mode === 'edit' && initialConnection ? { originalId: initialConnection.id } : {}),
        name: trimmedName,
        creationName: effectiveCreationName,
        ...(description.trim() ? { description: description.trim() } : { description: '' }),
        delayValidation,
        retainSameConnection,
        connectionString: computedConnectionString,
        ...(kind === 'http' ? { httpServerUserName: userId.trim() } : {}),
        ...(clearPassword ? { clearPassword: true } : {}),
        ...(hasTypedPassword ? { secretSlotOwnerId: draftSlotId } : {}),
        propertyExpressions: expressions,
        ...(mode === 'edit' && initialConnection?.fileSha256 && initialConnection.scope === scope && (scope === 'project' || initialConnection.packageId === packageId)
          ? { baseSha256: initialConnection.fileSha256 } : {})
      }, hasTypedPassword ? passwordInput : undefined)
      if (!aliveRef.current) return
      stagedDraftSecretRef.current = false
      setPasswordInput('')
      close()
    } catch (err) {
      if (!aliveRef.current) return
      setError(saveFailureText(err, 'Could not save connection manager.'))
      setSaving(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !saving) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape' && confirmDiscard) {
        setConfirmDiscard(false)
        return
      }
      if (event.key === 'Escape' && addingExpr) {
        setAddingExpr(false)
        return
      }
      requestClose()
    }
  }

  const showSqlFields = kind === 'oledb' || kind === 'adonet'
  const showPasswordRow = supportsPasswordForKind(kind) && !(showSqlFields && integratedSecurity)
  const suggestedProps = ssisConnectionExpressionProperties[kind] ?? ['ConnectionString']
  const effectiveHasPassword = (!clearPassword && (hadStoredPassword || passwordInput.length > 0))
  const detectedKindLabel = connectionKindLabel(classifySsisConnectionKind(effectiveCreationName, computedConnectionString))

  const headingTitle = mode === 'create' ? 'New Connection Manager' : pageTitle('Edit Connection Manager', initialConnection?.name ?? '')

  return <DialogWindow kind="ssisConnection" title={headingTitle} onClose={requestClose}>
    <form
      ref={setFormElement}
      tabIndex={-1}
      className="connection-modal ssis-modal ssis-cm-editor-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-cm-editor-title"
      noValidate
      onSubmit={event => { event.preventDefault(); void handleSubmit() }}
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-cm-editor-title"
        title={headingTitle}
        icon="plug"
        badges={<>
          <span className={`ssis-pill ${scope === 'project' ? 'accent' : 'neutral'}`}>
            {scope === 'project' ? 'Project' : 'Package'}
          </span>
          {isDirty && <span className="ssis-pill warn">Unsaved</span>}
        </>}
        closeLabel="Close Connection Manager Editor"
        disabled={saving}
        onClose={requestClose}
      />

      <div className="connection-scroll ssis-modal-body ssis-cm-editor-body">
        <div className="ssis-cm-form-grid">
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-name">Name</label>
            <input
              className="ui-field"
              ref={setNameInput}
              id="ssis-cm-name"
              type="text"
              value={name}
              disabled={saving}
              placeholder="e.g. DW_Prod"
              onChange={event => { setName(event.target.value); setError('') }}
            />
          </div>

          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-kind">Provider Type</label>
            <select
              className="ui-field"
              id="ssis-cm-kind"
              value={kind}
              disabled={saving}
              onChange={event => handleKindChange(event.target.value as SsisConnectionKind)}
            >
              {ssisConnectionKinds.map(option => <option key={option} value={option}>
                {connectionKindLabel(option)}
              </option>)}
            </select>
          </div>

          <div className={`ssis-form-field${scope === 'project' ? ' ssis-form-span' : ''}`}>
            <label htmlFor="ssis-cm-scope">Scope</label>
            <select
              className="ui-field"
              id="ssis-cm-scope"
              value={scope}
              disabled={saving || mode === 'edit' || isStandalone}
              onChange={event => setScope(event.target.value as SsisConnectionScope)}
            >
              {!isStandalone && <option value="project">Project (.conmgr — shared across packages)</option>}
              <option value="package">Package ({targetPackage?.name ?? 'stored inside .dtsx'})</option>
            </select>
          </div>

          {scope === 'package' && <div className="ssis-form-field">
            <label htmlFor="ssis-cm-package">Target Package</label>
            <select
              className="ui-field"
              id="ssis-cm-package"
              value={packageId}
              disabled={saving || mode === 'edit' || packages.length <= 1}
              onChange={event => setPackageId(event.target.value)}
            >
              {packages.map(pkg => <option key={pkg.id} value={pkg.id}>{pkg.name}</option>)}
            </select>
          </div>}
        </div>

        {/* Provider-specific structured fields */}
        {showSqlFields && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>Server &amp; database</span>
            <span className="ssis-pill info">{detectedKindLabel}</span>
          </div>
          <div className="ssis-cm-form-grid">
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-server">Server / Data Source</label>
              <input
                className="ui-field"
                id="ssis-cm-server"
                type="text"
                value={server}
                disabled={saving}
                placeholder="sql-prod.corp.local,1433"
                onChange={event => setServer(event.target.value)}
              />
            </div>
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-db">Initial Catalog / Database</label>
              <input
                className="ui-field"
                id="ssis-cm-db"
                type="text"
                value={database}
                disabled={saving}
                placeholder="FinanceDW"
                onChange={event => setDatabase(event.target.value)}
              />
            </div>
            {kind === 'oledb' && <div className="ssis-form-field">
              <label htmlFor="ssis-cm-provider">OLE DB Provider</label>
              <input
                className="ui-field"
                id="ssis-cm-provider"
                type="text"
                value={provider}
                disabled={saving}
                placeholder="MSOLEDBSQL.1"
                onChange={event => setProvider(event.target.value)}
              />
            </div>}
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-auth">Authentication</label>
              <select
                className="ui-field"
                id="ssis-cm-auth"
                value={integratedSecurity ? 'windows' : 'sql'}
                disabled={saving}
                onChange={event => setIntegratedSecurity(event.target.value === 'windows')}
              >
                <option value="windows">Windows Authentication (Integrated Security)</option>
                <option value="sql">SQL Server Login (User ID &amp; Password)</option>
              </select>
            </div>
            {!integratedSecurity && <div className="ssis-form-field">
              <label htmlFor="ssis-cm-user">User ID</label>
              <input
                className="ui-field"
                id="ssis-cm-user"
                type="text"
                value={userId}
                disabled={saving}
                placeholder="svc_etl_loader"
                onChange={event => setUserId(event.target.value)}
              />
            </div>}
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-timeout">Connect Timeout (seconds)</label>
              <input
                className="ui-field"
                id="ssis-cm-timeout"
                type="number"
                min={1}
                max={60}
                placeholder="Provider default"
                value={timeoutSeconds}
                disabled={saving}
                onChange={event => setTimeoutSeconds(event.target.value)}
              />
            </div>
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-encrypt">Encrypt Connection (TLS)</label>
              <select
                className="ui-field"
                id="ssis-cm-encrypt"
                value={encrypt === undefined ? '' : String(encrypt)}
                disabled={saving}
                onChange={event => {
                  const v = event.target.value
                  setEncrypt(v === '' ? undefined : v === 'strict' ? 'strict' : v === 'true')
                }}
              >
                <option value="">(Provider default — omit)</option>
                <option value="true">True (Encrypt)</option>
                <option value="false">False (Optional)</option>
                {initialFields.encrypt === 'strict' && <option value="strict">Strict</option>}
              </select>
            </div>
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-trust-cert">Trust Server Certificate</label>
              <select
                className="ui-field"
                id="ssis-cm-trust-cert"
                value={trustServerCertificate === undefined ? '' : trustServerCertificate ? 'true' : 'false'}
                disabled={saving}
                onChange={event => {
                  const v = event.target.value
                  setTrustServerCertificate(v === '' ? undefined : v === 'true')
                }}
              >
                <option value="">(Provider default — omit)</option>
                <option value="true">True</option>
                <option value="false">False</option>
              </select>
            </div>
          </div>
        </div>}

        {(kind === 'flatfile' || kind === 'file') && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>{kind === 'flatfile' ? 'Flat file path' : 'File / folder path'}</span>
          </div>
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-filepath">Path</label>
            <input
              className="ui-field"
              id="ssis-cm-filepath"
              type="text"
              value={filePath}
              disabled={saving}
              placeholder="data/inbound/partner_errors.csv"
              onChange={event => setFilePath(event.target.value)}
            />
          </div>
        </div>}

        {kind === 'excel' && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>Excel workbook</span>
            <span className="ssis-pill neutral">Windows host</span>
          </div>
          <div className="ssis-cm-form-grid">
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-excel-path">Workbook File Path</label>
              <input
                className="ui-field"
                id="ssis-cm-excel-path"
                type="text"
                value={filePath}
                disabled={saving}
                placeholder="data/monthly_budget.xlsx"
                onChange={event => setFilePath(event.target.value)}
              />
            </div>
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-excel-provider">ACE OLE DB Provider</label>
              <input
                className="ui-field"
                id="ssis-cm-excel-provider"
                type="text"
                value={provider}
                disabled={saving}
                placeholder="Microsoft.ACE.OLEDB.12.0"
                onChange={event => setProvider(event.target.value)}
              />
            </div>
          </div>
        </div>}

        {kind === 'http' && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>HTTP endpoint</span>
          </div>
          <div className="ssis-cm-form-grid">
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-url">Server URL</label>
              <input
                className="ui-field"
                id="ssis-cm-url"
                type="url"
                value={url}
                disabled={saving}
                placeholder="https://api.partner.example/v2/rates"
                onChange={event => setUrl(event.target.value)}
              />
            </div>
            <div className="ssis-form-field">
              <label htmlFor="ssis-cm-http-user">Server User Name (optional)</label>
              <input
                className="ui-field"
                id="ssis-cm-http-user"
                maxLength={512}
                type="text"
                value={userId}
                disabled={saving}
                placeholder="api_client"
                onChange={event => setUserId(event.target.value)}
              />
            </div>
          </div>
        </div>}

        {kind === 'smtp' && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>SMTP mail server</span>
          </div>
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-smtp">SMTP Server (host[:port])</label>
            <input
              className="ui-field"
              id="ssis-cm-smtp"
              type="text"
              value={smtpServer}
              disabled={saving}
              placeholder="smtp.corp.local:587"
              onChange={event => setSmtpServer(event.target.value)}
            />
          </div>
          <div className="ssis-cm-checks-row">
            <label className="ssis-checkbox-row">
              <input type="checkbox" checked={useWindowsAuth} disabled={saving} onChange={event => setUseWindowsAuth(event.target.checked)} />
              <span>Use Windows authentication</span>
            </label>
            <label className="ssis-checkbox-row">
              <input type="checkbox" checked={enableSsl} disabled={saving} onChange={event => setEnableSsl(event.target.checked)} />
              <span>Enable SSL / TLS</span>
            </label>
          </div>
        </div>}

        {(kind === 'http' || kind === 'smtp') && <p>Use Visual Studio to configure credentials. Keep passwords and tokens out of the URL and server name.</p>}

        {kind === 'custom' && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>Custom provider</span>
          </div>
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-creation">CreationName</label>
            <input
              className="ui-field"
              id="ssis-cm-creation"
              type="text"
              value={customCreationName}
              disabled={saving}
              placeholder="ODATA / SFTP / Custom"
              onChange={event => setCustomCreationName(event.target.value)}
            />
          </div>
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-raw">Non-Secret Connection String</label>
            <input
              className="ui-field"
              id="ssis-cm-raw"
              type="text"
              value={rawOverride}
              disabled={saving}
              placeholder="Service Document Url=https://…"
              onChange={event => setRawOverride(event.target.value)}
            />
          </div>
        </div>}

        {/* Password: write-only, so a saved one is never read back */}
        {showPasswordRow && <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>Credentials</span>
            {effectiveHasPassword
              ? <span className="ssis-pill ok"><Icon name="lock" /><span>Password stored</span></span>
              : <span className="ssis-pill neutral">No password</span>}
          </div>
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-password">
              {hadStoredPassword && !clearPassword ? 'New Password' : 'Password'}
            </label>
            <div className="ssis-password-row">
              <input
                className="ui-field"
                id="ssis-cm-password"
                type={showPassword ? 'text' : 'password'}
                value={passwordInput}
                disabled={saving}
                autoComplete="new-password"
                spellCheck={false}
                placeholder={hadStoredPassword && !clearPassword ? 'Leave blank to keep the saved password' : 'Enter password'}
                onChange={event => {
                  setPasswordInput(event.target.value)
                  if (event.target.value.length > 0) setClearPassword(false)
                }}
              />
              <button
                type="button"
                className="ui-button ssis-password-toggle"
                data-control-variant="secondary"
                aria-pressed={showPassword}
                aria-label={showPassword ? 'Hide Password' : 'Show Password'}
                disabled={saving}
                onClick={() => setShowPassword(value => !value)}
              >
                <Icon name="eye" />
                <span>{showPassword ? 'Hide' : 'Show'}</span>
              </button>
              {hadStoredPassword && !clearPassword && <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={saving}
                onClick={() => { setClearPassword(true); setPasswordInput('') }}
              >
                <Icon name="trash" />
                <span>Clear</span>
              </button>}
            </div>
            <p className="field-note">
              Saved passwords are never shown again. Enter a new one to replace it.
            </p>
          </div>
        </div>}

        {/* Parameterized Property Expressions (fx) */}
        <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>Parameterized expressions (fx)</span>
            <button
              type="button"
              className="ui-button ssis-fx-add-btn"
              data-control-variant="secondary"
              disabled={saving}
              onClick={() => {
                const nextProp = suggestedProps.find(prop => !expressions.some(e => e.name === prop)) ?? 'ConnectionString'
                void handleOpenExpressionHook(nextProp, '')
              }}
            >
              <Icon name="ssis-expression" />
              <span>Add Expression</span>
            </button>
          </div>

          {expressions.length === 0 && !addingExpr && <p className="field-note">
            No property expressions configured. Parameterize <code>ConnectionString</code> or <code>ServerName</code> with <code>@[$Project::...]</code> for environment-safe deployments.
          </p>}

          {expressions.length > 0 && <div className="ssis-cm-fx-list">
            {expressions.map(expr => <div key={expr.name} className="ssis-cm-fx-row">
              <button
                type="button"
                className="ssis-fx-chip"
                title={`Edit ${expr.name} Expression`}
                onClick={() => void handleOpenExpressionHook(expr.name, expr.expression)}
              >
                <Icon name="ssis-expression" />
                <span className="ssis-fx-prop">{expr.name}:</span>
                <span className="ssis-fx-val">{expr.expression}</span>
              </button>
              <button
                type="button"
                className="ui-button icon-button"
                aria-label={`Remove ${expr.name} Expression`}
                disabled={saving}
                onClick={() => removeExpression(expr.name)}
              >
                <Icon name="close" />
              </button>
            </div>)}
          </div>}

          {addingExpr && <div className="ssis-cm-fx-inline">
            <select
              className="ui-field"
              aria-label="Expression Property"
              value={newExprProp}
              onChange={event => setNewExprProp(event.target.value)}
            >
              {suggestedProps.map(prop => <option key={prop} value={prop}>{prop}</option>)}
            </select>
            <input
              className="ui-field"
              type="text"
              aria-label="SSIS Expression"
              value={newExprText}
              placeholder='@[$Project::DwConnectionString]'
              onChange={event => setNewExprText(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commitInlineExpression() } }}
            />
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={commitInlineExpression}>
              <Icon name="check" />
              <span>Apply</span>
            </button>
            <button type="button" className="ui-button icon-button" aria-label="Cancel Expression Edit" onClick={() => setAddingExpr(false)}>
              <Icon name="close" />
            </button>
          </div>}
        </div>

        {/* Options & Sanitized Preview */}
        <div className="ssis-cm-section">
          <div className="ssis-cm-section-hdr">
            <span>Options &amp; sanitized connection string</span>
          </div>
          <div className="ssis-form-field">
            <label htmlFor="ssis-cm-desc">Description</label>
            <input
              className="ui-field"
              id="ssis-cm-desc"
              type="text"
              value={description}
              disabled={saving}
              placeholder="Optional description"
              onChange={event => setDescription(event.target.value)}
            />
          </div>
          <div className="ssis-cm-checks-row">
            <label className="ssis-checkbox-row">
              <input type="checkbox" checked={delayValidation} disabled={saving} onChange={event => setDelayValidation(event.target.checked)} />
              <span>DelayValidation</span>
            </label>
            <label className="ssis-checkbox-row">
              <input type="checkbox" checked={retainSameConnection} disabled={saving} onChange={event => setRetainSameConnection(event.target.checked)} />
              <span>RetainSameConnection</span>
            </label>
          </div>
          <div className="ssis-cm-str-preview" title={computedConnectionString}>
            {computedConnectionString || '(empty connection string)'}
          </div>
        </div>

        {/* Workspace Trust & Test Connection Result Banner */}
        {!trusted && <TrustBanner
          role="status"
          folderLabel={project.name}
          message="Test Connection is blocked in Restricted Mode to prevent untrusted repositories from initiating outbound connections or COM provider activation."
          onTrust={onTrustWorkspace ? () => { void onTrustWorkspace(project.id) } : undefined}
        />}

        {testResult && <div className={`ssis-cm-test-feedback status-${testResult.status}`} role="status">
          <Icon name={testResult.ok ? 'pass' : testResult.status === 'untrusted' || testResult.status === 'unsupported' ? 'warning' : 'error'} />
          <div className="ssis-cm-test-copy">
            <strong>{testResult.message}</strong>
            <span>
              {testResult.engine !== 'none' ? `${testResult.engine === 'sqlclient' ? 'SqlClient' : 'Varia.SsisHost'} · ` : ''}
              {testResult.elapsedMs} ms
              {testResult.details ? ` · ${testResult.details}` : ''}
            </span>
          </div>
        </div>}

        {error && <p ref={errorRef} className="connect-error" role="alert">{error}</p>}
      </div>

      <DialogFooter
        leading={<button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={!trusted || saving || testing}
          title={trusted ? 'Test connection using current editor fields' : 'Workspace Trust required to test connections'}
          onClick={() => void handleTest()}
        >
          <Icon name={testing ? 'loading' : trusted ? 'beaker' : 'lock'} spin={testing} />
          <span>{testing ? 'Testing…' : 'Test Connection'}</span>
        </button>}
        trailing={<>
          <button className="ui-button primary" type="submit" disabled={saving || !name.trim()}>
            {saving ? 'Saving…' : mode === 'create' ? 'Create Connection' : 'Save Changes'}
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={saving} onClick={requestClose}>Cancel</button>
        </>}
        confirm={confirmDiscard ? {
          message: 'Closing discards your unsaved changes.',
          discardLabel: 'Discard & Close',
          onKeep: () => setConfirmDiscard(false),
          onDiscard: close
        } : undefined}
      />
    </form>
  </DialogWindow>
}
