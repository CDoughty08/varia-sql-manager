// Looks at the shape of an answer before the page uses it. An extension can return anything, null included.
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = value => typeof value === 'string'
const maybeText = value => value === undefined || value === null || isText(value)
const all = (value, test) => Array.isArray(value) && value.every(test)
const isColumn = item => isObject(item) && isText(item.name) && isText(item.type)

/** What a button may put into a setting, by the control of the setting. */
function isValueOf(value, { control, choices }) {
  switch (control) {
    case 'switch': return typeof value === 'boolean'
    case 'number': return Number.isSafeInteger(value)
    case 'choice': return choices.some(choice => choice.value === value)
    case 'columns': return all(value, isText)
    case 'fields': return isObject(value) && all(value.columns, item => isColumn(item) && maybeText(item.format))
    case 'text': case 'code': case 'picker': return isText(value)
    default: return false
  }
}

export const fits = {
  list: answer => isObject(answer) && maybeText(answer.missing) && maybeText(answer.next) && all(answer.items, item => isObject(item) && isText(item.value) && maybeText(item.detail)),
  describe: answer => isObject(answer) && maybeText(answer.missing) && all(answer.items, item => isColumn(item) && maybeText(item.whenEmpty) && maybeText(item.closed)
    && (item.openIf === undefined || item.openIf === null || isObject(item.openIf) && isText(item.openIf.setting) && isText(item.openIf.value) && isText(item.openIf.otherwise))),
  view: answer => isObject(answer) && isText(answer.text) && all(answer.unknown, isText),
  sample: answer => isObject(answer) && maybeText(answer.missing) && maybeText(answer.note) && all(answer.columns, isText) && all(answer.lines, line => isObject(line) && Number.isInteger(line.number) && isText(line.raw)
    && maybeText(line.error) && maybeText(line.skipped) && (line.values === undefined || line.values === null || all(line.values, value => value === null || isText(value)) && line.values.length === answer.columns.length)),
  button: (answer, setting) => isObject(answer) && maybeText(answer.missing) && isText(answer.message) && (answer.value === undefined || answer.value === null || isValueOf(answer.value, setting))
}
