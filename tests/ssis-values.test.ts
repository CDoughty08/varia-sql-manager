import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ssisParameterDataTypes } from '../src/shared/ssis/catalog'
import { ssisProjectParamTypes, ssisVariableTypes } from '../src/shared/ssis-studio/expressions'
import { validateSsisDesignValue } from '../src/shared/ssis-studio/variable-validation'
import { ssisValueHint, ssisValueNote, ssisValueProblem, ssisValueRule } from '../src/shared/ssis/values'

type Cases = Record<string, Record<'accept' | 'refuse' | 'backendOnly', string[]>>
// SsisActionChecks.cs holds ConvertVariant to the same cases, and SsisExpressionChecks.cs holds SsisValue to the design ones.
const { types, design } = JSON.parse(readFileSync('tests/fixtures/ssis-values.json', 'utf8')) as { types: Cases, design: Cases }

describe('SSIS typed values', () => {
  it('has cases for every parameter data type', () => {
    expect(Object.keys(types).sort()).toEqual([...ssisParameterDataTypes].sort())
  })
  it.each(Object.entries(types))('takes and refuses the values of the shared cases for %s', (type, { accept, refuse, backendOnly }) => {
    expect([...accept, ...backendOnly].filter(value => ssisValueProblem(type, value) !== undefined)).toEqual([])
    expect(refuse.filter(value => ssisValueProblem(type, value) !== ssisValueRule(type) || !ssisValueRule(type))).toEqual([])
  })
  it('has a few words for what each refused value lacks', () => {
    const hints = Object.entries(types).flatMap(([type, { refuse }]) => refuse.map(value => ssisValueHint(type, value)))
    expect(hints.filter(hint => !hint || hint.length > 'At least -2,147,483,648'.length)).toEqual([])
    expect([['Int32', 'abc'], ['Int32', '2147483648'], ['Int32', '-2147483649'], ['Int64', '9223372036854775808'], ['Int64', '-9223372036854775809'], ['Boolean', 'yes'], ['Double', 'ten'], ['Double', '1e400'], ['DateTime', 'next week'], ['DateTime', '1752-12-31']].map(([type, value]) => ssisValueHint(type, value)))
      .toEqual(['Enter a whole number', 'At most 2,147,483,647', 'At least -2,147,483,648', 'Too large for Int64', 'Too small for Int64', 'Enter True or False', 'Enter a number', 'Out of range', 'A date like 2026-10-21', 'From 1753-01-01 on'])
  })
  it('has a note no longer than an Int32\'s, whose limits a form still has room for', () => {
    expect(ssisParameterDataTypes.filter(type => (ssisValueNote(type)?.length ?? 0) > ssisValueRule('Int32')!.length)).toEqual([])
    expect([ssisValueNote('Int64'), ssisValueNote('Byte'), ssisValueNote('String')]).toEqual(['Enter a whole number that fits Int64.', ssisValueRule('Byte'), undefined])
  })
  it('names what the value must be', () => {
    expect(ssisValueProblem('Int32', 'abc')).toBe('Enter a whole number from -2,147,483,648 to 2,147,483,647.')
    expect(ssisValueProblem('toString', 'abc')).toBeUndefined()
  })
})

describe('design values of variables and project parameters', () => {
  // A variable's type list leaves out the types only a package from elsewhere has.
  const variableTypes = [...ssisVariableTypes, { code: 72, name: 'Guid' }, { code: 6, name: 'Decimal' }]
  it('has cases for every data type', () => {
    expect(Object.keys(design).sort()).toEqual([...new Set([...variableTypes, ...ssisProjectParamTypes].map(type => type.name))].sort())
  })
  it.each([
    ...variableTypes.map(type => ['variable', type.name, type.code] as const),
    ...ssisProjectParamTypes.map(type => ['projectParam', type.name, type.code] as const)
  ])('takes and refuses the shared cases for a %s of type %s (%i)', (surface, name, code) => {
    const { accept, refuse, backendOnly } = design[name]
    expect([...accept, ...backendOnly].filter(value => validateSsisDesignValue(value, surface, code) !== null)).toEqual([])
    expect(refuse.filter(value => !validateSsisDesignValue(value, surface, code)?.includes(name))).toEqual([])
  })
})
