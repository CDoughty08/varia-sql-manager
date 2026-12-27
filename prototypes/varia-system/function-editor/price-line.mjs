// How price-line of docs/platform-functions.md is drawn, as a list of what somebody does. The scripts do this list by mouse and
// by keyboard, and the checks do it on the data alone. `at` is a place in the container, and only says where the node stands.
export const priceLine = [
  { do: 'signature', name: 'price-line', takes: [['Quantity', 'int'], ['UnitPrice', 'decimal(19,4)'], ['DiscountCodes', 'nvarchar(200)'], ['TaxRate', 'decimal(9,4)']], gives: [['NetAmount', 'decimal(19,2)']], results: ['priced'] },
  { do: 'add', what: 'event', makes: 'on-row', at: [0, 0] },
  { do: 'add', what: 'variable', makes: 'variable', behind: 'on-row', at: [244, 0] },
  { do: 'fill', node: 'variable', fields: { name: 'running', type: 'decimal', value: 'line.Quantity * line.UnitPrice' } },
  { do: 'add', what: 'each', makes: 'for-each', behind: 'variable', at: [552, 0] },
  { do: 'fill', node: 'for-each', fields: { item: 'discount' } },
  { do: 'add', what: 'if', makes: 'if', behind: 'each-turn', into: 'for-each', at: [228, 64] },
  { do: 'add', what: 'set', makes: 'set', into: 'if', at: [32, 64] },
  { do: 'fill', node: 'set', fields: { variable: 'running', value: 'running * (1 - discount.Rate)' } },
  { do: 'add', what: 'send', makes: 'send-row', behind: 'for-each', at: [1160, 0] },
  { do: 'add', what: 'add', makes: 'add-to-a-result', behind: 'send-row', at: [1452, 0] },
  { do: 'fill', node: 'add-to-a-result', fields: { value: '1' } },
  { do: 'add', what: 'Discounts.For', makes: 'discounts-for', behind: 'on-row', at: [272, 112] },
  { do: 'add', what: 'TaxRules.Net', makes: 'taxrules-net', behind: 'for-each', at: [864, 272] },
  { do: 'fill', node: 'taxrules-net', fields: { gross: 'running' } },
  { do: 'next', from: 'on-row', to: 'variable' },
  { do: 'next', from: 'variable', to: 'for-each' },
  { do: 'next', from: 'each-turn', to: 'if' },
  { do: 'next', from: 'for-each', to: 'send-row' },
  { do: 'next', from: 'send-row', to: 'add-to-a-result' },
  { do: 'value', from: 'on-row', port: 'DiscountCodes', to: 'discounts-for', input: 'codes' },
  { do: 'value', from: 'discounts-for', port: 'value', to: 'for-each', input: 'in' },
  { do: 'value', from: 'each-turn', port: 'IsValid', to: 'if', input: 'condition' },
  { do: 'value', from: 'on-row', port: 'TaxRate', to: 'taxrules-net', input: 'rate' },
  { do: 'value', from: 'taxrules-net', port: 'value', to: 'send-row', input: 'NetAmount' }
]
const without = (...makes) => priceLine.filter(item => ![item.makes, item.node, item.from, item.to].some(id => makes.includes(id)))

/** Drawings with a mistake that a person or a generator could make. Their C# compiles, so only the ten rows can tell. */
export const wrong = {
  'no-branch': [...without('if', 'set'), { do: 'add', what: 'set', makes: 'set', into: 'for-each', at: [228, 64] }, { do: 'fill', node: 'set', fields: { variable: 'running', value: 'running * (1 - discount.Rate)' } }, { do: 'next', from: 'each-turn', to: 'set' }],
  'loop-last': [...priceLine.filter(item => !(item.do === 'next' && ['variable', 'for-each', 'send-row'].includes(item.from))), { do: 'next', from: 'variable', to: 'send-row' }, { do: 'next', from: 'send-row', to: 'add-to-a-result' }, { do: 'next', from: 'add-to-a-result', to: 'for-each' }],
  'count-in-the-loop': [...without('add-to-a-result'), { do: 'add', what: 'add', makes: 'add-to-a-result', into: 'if', at: [340, 64] }, { do: 'fill', node: 'add-to-a-result', fields: { value: '1' } }, { do: 'next', from: 'set', to: 'add-to-a-result' }]
}
