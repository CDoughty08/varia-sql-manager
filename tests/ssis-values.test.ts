import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ssisParameterDataTypes } from '../src/shared/ssis/catalog'
import { ssisValueProblem, ssisValueRule } from '../src/shared/ssis/values'

// SsisActionChecks.cs holds ConvertVariant to the same cases.
const { types } = JSON.parse(readFileSync('tests/fixtures/ssis-values.json', 'utf8')) as { types: Record<string, Record<'accept' | 'refuse' | 'backendOnly', string[]>> }

describe('SSIS typed values', () => {
  it('has cases for every parameter data type', () => {
    expect(Object.keys(types).sort()).toEqual([...ssisParameterDataTypes].sort())
  })
  it.each(Object.entries(types))('takes and refuses the values of the shared cases for %s', (type, { accept, refuse, backendOnly }) => {
    expect([...accept, ...backendOnly].filter(value => ssisValueProblem(type, value) !== undefined)).toEqual([])
    expect(refuse.filter(value => ssisValueProblem(type, value) !== ssisValueRule(type) || !ssisValueRule(type))).toEqual([])
  })
  it('names what the value must be', () => {
    expect(ssisValueProblem('Int32', 'abc')).toBe('Enter a whole number from -2,147,483,648 to 2,147,483,647.')
    expect(ssisValueProblem('toString', 'abc')).toBeUndefined()
  })
})
