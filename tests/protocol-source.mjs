import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import ts from 'typescript'

const normalize = file => resolve(file).replaceAll('\\', '/')

export async function readProtocolSources(directory) {
  const files = await readdir(directory, { recursive: true, withFileTypes: true })
  const sources = await Promise.all(files
    .filter(file => file.isFile() && /\.(?:[cm]?js|ts)$/.test(file.name) && !file.name.endsWith('.d.ts'))
    .map(async file => {
      const name = normalize(resolve(file.parentPath, file.name))
      return [name, await readFile(name, 'utf8')]
    }))
  assert.ok(sources.length, 'no JS/TS protocol sources in ' + directory)
  return new Map(sources)
}

function createProgram(sources) {
  const files = new Map([...sources].map(([file, source]) => [normalize(file), source]))
  const options = {
    allowJs: true, noEmit: true, noLib: true, types: [],
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler
  }
  const host = ts.createCompilerHost(options)
  host.fileExists = file => files.has(normalize(file))
  host.readFile = file => files.get(normalize(file))
  host.directoryExists = directory => [...files.keys()].some(file => file.startsWith(normalize(directory) + '/'))
  host.getSourceFile = (file, languageVersion) => {
    const source = host.readFile(file)
    if (source !== undefined) return ts.createSourceFile(file, source, languageVersion, true)
  }
  return ts.createProgram([...files.keys()], options, host)
}

const emptyValue = () => ({ strings: new Set(), functions: new Set(), objects: new Set(), request: false, unknown: false })

function mergeValues(values) {
  const result = emptyValue()
  for (const value of values) {
    for (const key of ['strings', 'functions', 'objects']) for (const item of value[key]) result[key].add(item)
    for (const key of ['request', 'unknown']) result[key] ||= value[key]
  }
  return result
}

function propertyName(node) {
  if (!node) return undefined
  if (ts.isComputedPropertyName(node)) node = node.expression
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text
}

// Resolve finite alternatives conservatively. Unsupported input remains visible even
// when another branch resolves, so a known action cannot hide a dynamic call.
export function scanProtocolSources(sources) {
  const program = createProgram(sources)
  const checker = program.getTypeChecker()
  const sourceFiles = program.getSourceFiles()
  const bindings = new Map()
  const calls = []
  const nodes = []
  const unknownInput = { kind: ts.SyntaxKind.Unknown }
  const returnValues = new Map()
  const restArguments = new Map()
  let bindingCount = 0

  function symbolAt(node) {
    let symbol = checker.getSymbolAtLocation(node)
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    return symbol
  }

  function bind(name, expression, path = []) {
    if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      name.elements.forEach((element, index) => {
        if (!ts.isBindingElement(element)) return
        const key = ts.isArrayBindingPattern(name) ? String(index) : propertyName(element.propertyName ?? element.name)
        bind(element.name, expression, [...path, key])
        if (element.initializer) bind(element.name, element.initializer)
      })
      return
    }
    const symbol = symbolAt(name)
    if (!symbol || !expression) return
    const entries = bindings.get(symbol) ?? []
    if (entries.some(entry => entry.expression === expression && entry.path.join('.') === path.join('.'))) return
    entries.push({ expression, path })
    bindings.set(symbol, entries)
    bindingCount++
  }

  function collect(node) {
    nodes.push(node)
    if (ts.isCallExpression(node)) calls.push(node)
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.initializer) bind(node.name, node.initializer)
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      for (const declaration of node.initializer.declarations) bind(declaration.name, node.expression, ['*'])
    }
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind) && ts.isIdentifier(node.left)) {
      bind(node.left, node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right : node)
    }
    ts.forEachChild(node, collect)
  }

  for (const source of sourceFiles) {
    assert.equal(source.parseDiagnostics.length, 0, 'cannot parse ' + source.fileName)
    collect(source)
  }

  function literalType(node) {
    const declaration = symbolAt(node)?.declarations?.find(declaration => declaration.type)
    if (!declaration) return { ...emptyValue(), unknown: true }
    const type = checker.getTypeFromTypeNode(declaration.type)
    const alternatives = type.isUnion() ? type.types : [type]
    const value = emptyValue()
    if (alternatives.every(item => item.isStringLiteral())) {
      for (const item of alternatives) value.strings.add(item.value)
    } else value.unknown = true
    return value
  }

  function readProperty(value, key, active) {
    const results = []
    for (const object of value.objects) {
      if (active.has(object)) continue
      const next = new Set(active).add(object)
      if (ts.isArrayLiteralExpression(object)) {
        const elements = key === '*' ? object.elements : [object.elements[Number(key)]]
        results.push(...elements.map(element => evaluate(element, next)))
        continue
      }
      const members = object.properties.filter(property => property.name && propertyName(property.name) === key)
      for (const member of members) {
        if (ts.isShorthandPropertyAssignment(member)) {
          const symbol = checker.getShorthandAssignmentValueSymbol(member)
          results.push(evaluateSymbol(symbol, member.name, next))
        } else if (ts.isMethodDeclaration(member)) {
          const result = emptyValue()
          result.functions.add(member)
          results.push(result)
        } else results.push(evaluate(member.initializer, next))
      }
      for (const spread of object.properties.filter(ts.isSpreadAssignment)) {
        results.push(readProperty(evaluate(spread.expression, next), key, next))
      }
      if (!members.length && !object.properties.some(ts.isSpreadAssignment)) results.push({ ...emptyValue(), unknown: true })
    }
    const result = mergeValues(results)
    result.unknown ||= value.unknown || !results.length
    return result
  }

  function requestSymbol(symbol) {
    return symbol?.name === 'request' || symbol?.declarations?.some(declaration => declaration.type &&
      ts.isTypeReferenceNode(declaration.type) && symbolAt(declaration.type.typeName)?.name === 'HostRequest')
  }

  function evaluateSymbol(symbol, node, active) {
    const value = emptyValue()
    // Existing injected request parameters and the transport function are roots.
    // HostRequest also identifies renamed typed parameters and imports.
    if ((ts.isIdentifier(node) && node.text === 'request') || requestSymbol(symbol)) {
      value.request = true
      return value
    }
    if (!symbol) return literalType(node)
    if (active.has(symbol)) return value
    const next = new Set(active).add(symbol)
    const entries = bindings.get(symbol)
    if (entries?.length) {
      return mergeValues(entries.map(entry => {
        let result = evaluate(entry.expression, next)
        for (const key of entry.path) result = readProperty(result, key, next)
        return result
      }))
    }
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) value.functions.add(declaration)
    }
    if (value.functions.size) return value
    return literalType(node)
  }

  function invocation(call) {
    const callee = call.expression
    if (ts.isPropertyAccessExpression(callee) && ['call', 'apply'].includes(callee.name.text)) {
      const args = callee.name.text === 'call' ? call.arguments.slice(1)
        : call.arguments[1] && ts.isArrayLiteralExpression(call.arguments[1]) ? [...call.arguments[1].elements] : [unknownInput]
      return { callee: callee.expression, args }
    }
    return { callee, args: [...call.arguments] }
  }

  function returns(fn) {
    if (returnValues.has(fn)) return returnValues.get(fn)
    if (!fn.body) return []
    if (!ts.isBlock(fn.body)) return [fn.body]
    const results = []
    function visit(node) {
      if (ts.isReturnStatement(node)) { if (node.expression) results.push(node.expression) }
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit)
    }
    ts.forEachChild(fn.body, visit)
    returnValues.set(fn, results)
    return results
  }

  function evaluate(node, active = new Set()) {
    const value = emptyValue()
    if (!node) return { ...value, unknown: true }
    if (active.size > 100) return { ...value, unknown: true }
    if (active.has(node)) return value
    active = new Set(active).add(node)
    if (ts.isSpreadElement(node)) return readProperty(evaluate(node.expression, active), '0', active)
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) value.strings.add(node.text)
    else if (ts.isIdentifier(node)) return evaluateSymbol(symbolAt(node), node, active)
    else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)) return evaluate(node.expression, active)
    else if (ts.isConditionalExpression(node)) return mergeValues([evaluate(node.whenTrue, active), evaluate(node.whenFalse, active)])
    else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      return mergeValues([evaluate(node.left, active), evaluate(node.right, active)])
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) value.functions.add(node)
    else if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) value.objects.add(node)
    else if (ts.isPropertyAccessExpression(node)) {
      if (requestSymbol(symbolAt(node.name)) || node.name.text === 'request') value.request = true
      else return readProperty(evaluate(node.expression, active), node.name.text, active)
    }
    else if (ts.isElementAccessExpression(node)) {
      const keys = evaluate(node.argumentExpression, active)
      const object = evaluate(node.expression, active)
      const result = mergeValues([...keys.strings].map(key => readProperty(object, key, active)))
      result.unknown ||= keys.unknown || !keys.strings.size
      return result
    } else if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'bind') {
        if (node.arguments.length <= 1) return evaluate(node.expression.expression, active)
        const target = evaluate(node.expression.expression, active)
        if (target.request) return { ...target, unknown: true }
      }
      const { callee } = invocation(node)
      const target = evaluate(callee, active)
      const result = mergeValues([...target.functions].flatMap(fn => returns(fn).map(expression => evaluate(expression, active))))
      result.unknown ||= target.unknown || target.request || !target.functions.size
      return result
    } else return { ...value, unknown: true }
    return value
  }

  // Argument edges are added until aliases, callbacks, object injection and
  // returned functions expose no new callees. Values are evaluated afterwards.
  let previousCount
  do {
    previousCount = bindingCount
    for (const call of calls) {
      const { callee, args } = invocation(call)
      for (const fn of evaluate(callee).functions) {
        fn.parameters.forEach((parameter, index) => {
          if (parameter.dotDotDotToken) {
            let argumentsByIndex = restArguments.get(call)
            if (!argumentsByIndex) restArguments.set(call, argumentsByIndex = new Map())
            let rest = argumentsByIndex.get(index)
            if (!rest) {
              rest = ts.factory.createArrayLiteralExpression(args.slice(index))
              argumentsByIndex.set(index, rest)
            }
            bind(parameter.name, rest)
            return
          }
          const argument = args[index]
          if (parameter.initializer && (!argument || (ts.isIdentifier(argument) && argument.text === 'undefined'))) return
          bind(parameter.name, argument ?? unknownInput)
        })
      }
    }
  } while (previousCount !== bindingCount)

  function eventReference(node, active = new Set()) {
    if (!node || active.has(node)) return false
    const next = new Set(active).add(node)
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'event'
    if (ts.isElementAccessExpression(node)) return propertyName(node.argumentExpression) === 'event'
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
      return eventReference(node.expression, next)
    }
    if (!ts.isIdentifier(node)) return false
    const symbol = symbolAt(node)
    if (symbol?.declarations?.some(declaration => ts.isBindingElement(declaration) &&
      propertyName(declaration.propertyName ?? declaration.name) === 'event')) return true
    return bindings.get(symbol)?.some(entry => entry.path.at(-1) === 'event' ||
      (!entry.path.length && eventReference(entry.expression, next))) ?? false
  }

  function location(node) {
    const source = node.getSourceFile()
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart())
    return source.fileName + ':' + (line + 1) + ':' + (character + 1) + ' ' + node.getText().slice(0, 160)
  }

  const actions = new Set()
  const events = new Set()
  const emittedEvents = new Set()
  const requestCalls = []
  const unresolved = []
  function record(node, expression, names, kind) {
    const value = evaluate(expression)
    for (const name of value.strings) names.add(name)
    if (value.unknown || !value.strings.size) unresolved.push(kind + ' requires explicit verification at ' + location(node))
  }
  for (const call of calls) {
    const { callee, args } = invocation(call)
    const target = evaluate(callee)
    if (!target.request) continue
    requestCalls.push(location(call))
    if (target.unknown) unresolved.push('request target requires explicit verification at ' + location(call))
    record(call, args[0], actions, 'request action')
  }
  const comparisons = [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]
  for (const node of nodes) {
    if (ts.isBinaryExpression(node) && comparisons.includes(node.operatorToken.kind)) {
      if (eventReference(node.left)) record(node, node.right, events, 'browser event')
      if (eventReference(node.right)) record(node, node.left, events, 'browser event')
    }
    if (ts.isSwitchStatement(node) && eventReference(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause)) record(clause, clause.expression, events, 'browser event')
      }
    }
    if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'event') record(node, node.initializer, emittedEvents, 'emitted event')
  }

  function typeNames(name) {
    const declarations = sourceFiles.flatMap(source => source.statements.filter(statement =>
      (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === name))
    assert.ok(declarations.length, 'missing protocol type ' + name)
    return new Set(declarations.flatMap(declaration => checker.getPropertiesOfType(checker.getTypeAtLocation(declaration)).map(symbol => symbol.name)))
  }
  return { actions, events, emittedEvents, requestCalls, unresolved, typeNames }
}

export function assertProtocolCoverage(coverage, { actions, events, requiredEvents = [] }) {
  assert.ok(coverage.requestCalls.length && coverage.actions.size, 'no frontend Host request calls found')
  assert.deepEqual(coverage.unresolved, [], 'unresolved protocol calls require explicit verification')
  for (const action of coverage.actions) assert.ok(actions.includes(action), 'unfrozen frontend action ' + action)
  for (const event of coverage.events) assert.ok(events.includes(event), 'unfrozen browser event ' + event)
  for (const event of requiredEvents) assert.ok(coverage.events.has(event), 'no browser handler for Host event ' + event)
}
