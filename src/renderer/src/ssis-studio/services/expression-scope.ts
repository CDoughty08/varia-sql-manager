import type { SsisExpressionEditorRequest } from '../../../../shared/ssis-studio/expression-hook'
import { expressionVariableRefs, scopePosition, type SsisExpressionScope, type SsisScopeItem } from '../../../../shared/ssis-studio/expression-scope'
import { ssisProjectParamTypes } from '../../../../shared/ssis-studio/expressions'
import { unwrap, type SsisServiceHost } from './types'

/** What an expression can use where it stands; `items` are those around it in the open package. No editor holds this reading of the package, so the change guard is not told of it. */
export async function getExpressionScope(ssis: SsisServiceHost['api']['ssisStudio'], { projectId, packageId, scopeId: refId }: SsisExpressionEditorRequest, items?: readonly SsisScopeItem[]): Promise<SsisExpressionScope> {
  if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
  if (packageId) {
    const snapshot = unwrap(await ssis.getPackageVariables({ ...(projectId ? { projectId } : {}), packageId }))
    const position = scopePosition(snapshot.scopes, refId, items)
    return { variables: expressionVariableRefs(snapshot, position), ...position }
  }
  if (!projectId) return { variables: [] }
  const { parameters } = unwrap(await ssis.getProjectParams(projectId))
  return {
    variables: parameters.map(({ name, dataType, dataTypeName, sensitive, value }) => ({
      scope: '$Project', name, dataType: ssisProjectParamTypes.find(type => type.code === dataType)?.ssisType ?? dataTypeName, valuePreview: sensitive ? '[SENSITIVE]' : (value ?? '')
    }))
  }
}
