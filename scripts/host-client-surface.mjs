/** Read published browser registrations without executing host JavaScript. */
import ts from 'typescript'

function statements(source) {
  const file = ts.createSourceFile(
    'bundle.js',
    source,
    ts.ScriptTarget.Latest,
    true,
  )
  if (file.parseDiagnostics.length)
    throw new Error('cannot parse host client bundle')
  return file.statements
}

/** Older shells link the package root as ESM, including aliased exports. */
export function esmNames(source) {
  const names = new Set()
  for (const node of statements(source)) {
    if (
      !ts.isExportDeclaration(node) ||
      !node.exportClause ||
      !ts.isNamedExports(node.exportClause)
    )
      continue
    for (const item of node.exportClause.elements) names.add(item.name.text)
  }
  if (!names.size) throw new Error('no named ESM exports in host package root')
  return names
}

function field(object, name) {
  return object.properties.find(
    (p) => ts.isPropertyAssignment(p) && p.name.text === name,
  )?.initializer
}

/** Only the package's main factory publishes exports. Its chunks have private namespaces. */
export function clientRegistration(source, name) {
  for (const node of statements(source)) {
    if (
      !ts.isExpressionStatement(node) ||
      !ts.isCallExpression(node.expression)
    )
      continue
    const call = node.expression
    if (call.expression.getText() !== 'window.__ModuleLoader__.load') continue
    const row = call.arguments[0]
    if (!row || !ts.isObjectLiteralExpression(row) || field(row, 'chunk'))
      continue
    const id = field(row, 'id')
    if (!id || !ts.isStringLiteralLike(id) || id.text !== name) continue
    const factory = field(row, 'factory')
    if (!factory || !ts.isArrowFunction(factory) || !ts.isBlock(factory.body))
      break
    const names = new Set()
    for (const statement of factory.body.statements) {
      if (!ts.isExpressionStatement(statement)) continue
      const assignment = statement.expression
      if (
        !ts.isBinaryExpression(assignment) ||
        assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken
      )
        continue
      const target = assignment.left
      if (
        ts.isPropertyAccessExpression(target) &&
        ['exports', 'module.exports'].includes(target.expression.getText())
      )
        names.add(target.name.text)
    }
    const result = factory.body.statements.at(-1)
    if (
      !result ||
      !ts.isReturnStatement(result) ||
      result.expression?.getText() !== 'module.exports'
    )
      throw new Error(`cannot verify ${name} factory return value`)
    const provides = field(row, 'provides')
    const modules = new Set([name])
    if (provides) {
      if (!ts.isObjectLiteralExpression(provides))
        throw new Error(`cannot read ${name} provides`)
      for (const property of provides.properties) {
        if (
          !ts.isPropertyAssignment(property) ||
          !property.name.text ||
          !ts.isArrowFunction(property.initializer)
        )
          throw new Error(`cannot read ${name} module provider`)
        modules.add(property.name.text)
      }
    }
    return { names, modules }
  }
  throw new Error(`cannot read the main client registration of ${name}`)
}
