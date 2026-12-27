// What a Function can call here: made-up stand-ins, whose C# is in library/Library.cs. Rune would read this from the code of
// the project. If the two differ, the C# of a Function that uses them does not compile.
export interface Named { readonly name: string; readonly type: string }
export interface Method { readonly name: string; readonly takes: readonly Named[]; readonly gives: string; /** What its value is called in the C#. */ readonly as: string; readonly about: string }

/** All of them only compute, so they need no place in the order. */
export const methods: readonly Method[] = [
  { name: 'Discounts.For', takes: [{ name: 'codes', type: 'string' }], gives: 'IEnumerable<Discount>', as: 'discounts', about: 'The discounts of some codes' },
  { name: 'TaxRules.Net', takes: [{ name: 'gross', type: 'decimal' }, { name: 'rate', type: 'decimal' }], gives: 'decimal', as: 'net', about: 'Takes the tax out of an amount' }
]
export const members: Readonly<Record<string, readonly Named[]>> = {
  Discount: [{ name: 'Code', type: 'string' }, { name: 'Rate', type: 'decimal' }, { name: 'IsValid', type: 'bool' }]
}

export const itemOf = (type: string | undefined): string | undefined => type?.match(/^IEnumerable<(\w+)>$/)?.[1]
/** Whether C# takes a value of the one type where the other is wanted. A type that is not known is left to the compiler. */
export const fits = (from: string | undefined, to: string | undefined): boolean => from === undefined || to === undefined || from === to || (to === 'list' && !!itemOf(from)) || (from === 'int' && (to === 'long' || to === 'decimal')) || (from === 'long' && to === 'decimal')

/** The C# type of a column, or nothing if this proof does not know it. */
export function csharpOf(sql: string): string | undefined {
  const [, precision, scale] = sql.match(/^decimal\((\d+),(\d+)\)$/) ?? []
  // C# holds 28 digits for certain, SQL Server up to 38.
  if (precision !== undefined) return Number(precision) >= 1 && Number(precision) <= 28 && Number(scale) <= Number(precision) ? 'decimal' : undefined
  return /^nvarchar\((\d+|max)\)$/.test(sql) ? 'string' : ({ int: 'int', bigint: 'long', bit: 'bool' } as Record<string, string>)[sql]
}
