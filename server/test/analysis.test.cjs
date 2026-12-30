const assert = require('node:assert/strict');
const test = require('node:test');
const { LspService } = require('../out/LspService');

function document(text, name = 'main') {
    return LspService.TextDocument.create(`file:///project/${name}.ride`, 'ride', 1, text);
}

function at(doc, word, delta = 0) {
    const index = doc.getText().lastIndexOf(word);
    assert.notEqual(index, -1);
    return doc.positionAt(index + delta);
}

test('reports individual compiler errors at their source ranges with CRLF', () => {
    const doc = document('let x = unknown\r\nx == missing');
    const errors = new LspService().validateTextDocument(doc);
    assert.deepEqual(errors.map(e => doc.getText(e.range)), ['unknown', 'missing']);
    assert.match(errors[0].message, /unknown/);
    assert.match(errors[1].message, /missing/);
});

test('keeps directive and unrecoverable parsing errors visible', () => {
    for (const text of ['{-# STDLIB_VERSION 999 #-}\ntrue', 'let x =']) {
        assert.ok(new LspService().validateTextDocument(document(text)).length);
    }
});

test('hover uses the inferred overload across documents and reused version numbers', () => {
    const service = new LspService();
    const a = document('let x = take("hi", 1)\nx == "h"');
    const b = document('let x = 1\nx == 1', 'other');
    service.validateTextDocument(a);
    service.validateTextDocument(b);
    assert.deepEqual(service.hover(a, at(a, 'x')).contents, ['**x**: String']);
    assert.deepEqual(service.hover(b, at(b, 'x')).contents, ['**x**: Int']);
    const edited = document('let x = true\nx');
    assert.deepEqual(service.hover(edited, at(edited, 'x')).contents, ['**x**: Boolean']);
    assert.equal(service.definition(edited, at(edited, 'x')).range.start.character, 4);
});

test('resolves a narrowed match binding and a getter', () => {
    const doc = document('match tx { case t: TransferTransaction => t.amount > 0 case _ => false }');
    const service = new LspService();
    const p = at(doc, 't.amount');
    assert.equal(service.definition(doc, p).range.start.character, 16);
    assert.match(service.hover(doc, p).contents[0], /TransferTransaction/);
    assert.equal(service.hover(doc, at(doc, 'amount')).contents[0], '**amount**: Int');
});

test('uses the right function scope and resolves DApp invocation arguments', () => {
    const doc = document(`{-# STDLIB_VERSION 5 #-}
{-# CONTENT_TYPE DAPP #-}
func first(a: Int) = a
@Callable(i)
func call(a: Int) = [IntegerEntry("x", a), BinaryEntry("y", i.caller.bytes)]`);
    const service = new LspService();
    assert.deepEqual(service.validateTextDocument(doc), []);
    const arg = service.definition(doc, at(doc, 'a)'));
    assert.equal(doc.getText(arg.range), 'a');
    assert.equal(arg.range.start.line, 4);
    assert.equal(service.definition(doc, at(doc, 'i.caller')).range.start.line, 3);
});

test('local function signatures preserve union and list types and nested parameter selection', () => {
    const doc = document('func pick(a: Int|String, b: List[Int]) = a\npick(size("a,b"), [1,2]) == 3');
    const service = new LspService();
    const p = at(doc, 'pick');
    assert.equal(service.definition(doc, p).range.start.character, 5);
    assert.match(service.hover(doc, p).contents[0], /pick\(a: Int\|String, b: List\[Int\]\)/);
    const help = service.signatureHelp(doc, at(doc, '2]'));
    assert.equal(help.activeParameter, 1);
    assert.deepEqual(help.signatures[0].parameters.map(p => p.label), ['a: Int|String', 'b: List[Int]']);
    assert.match(service.signatureHelp(doc, at(doc, 'a,b')).signatures[0].label, /^size\(/);
    assert.deepEqual(service.signatureHelp(doc, at(doc, ' ==')), {signatures: []});
});

test('helps with incomplete calls and hides the receiver of postfix calls', () => {
    const service = new LspService();
    const doc = document('take(take("x,y", 1), ');
    const help = service.signatureHelp(doc, doc.positionAt(doc.getText().length));
    assert.equal(help.activeParameter, 1);
    assert.match(help.signatures[0].label, /^take\(/);
    const postfix = document('"abc".take(2) == "ab"');
    const method = service.signatureHelp(postfix, at(postfix, '2'));
    assert.equal(method.activeParameter, 0);
    assert.equal(method.signatures[0].parameters.length, 1);
});

test('revalidating identical source refreshes imports without jumping into a directive', () => {
    const service = new LspService();
    const doc = document('{-# STDLIB_VERSION 5 #-}\n{-# CONTENT_TYPE EXPRESSION #-}\n{-# IMPORT lib.ride #-}\ntestVar == testVar');
    for (const [value, type] of [['true', 'Boolean'], ['1', 'Int']]) {
        const lib = '{-# STDLIB_VERSION 5 #-}\n{-# CONTENT_TYPE LIBRARY #-}\nlet testVar = ' + value;
        assert.deepEqual(service.validateTextDocument(doc, {'lib.ride': lib}), []);
        assert.equal(service.hover(doc, at(doc, 'testVar')).contents[0], '**testVar**: ' + type);
        assert.equal(service.definition(doc, at(doc, 'testVar')), null);
    }
});

test('recovers a local signature while typing without replacing the validation result', () => {
    const doc = document('func add(a: Int, b: Int) = a + b\nadd(1, ');
    const service = new LspService();
    assert.ok(service.validateTextDocument(doc).length);
    const help = service.signatureHelp(doc, doc.positionAt(doc.getText().length));
    assert.equal(help.activeParameter, 1);
    assert.equal(help.signatures[0].label, 'add(a: Int, b: Int): Int');
});

test('cached documents use their own standard library for built-in signatures', () => {
    const service = new LspService();
    const a = document('{-# STDLIB_VERSION 5 #-}\ncontains("ab", "a")');
    const b = document('{-# STDLIB_VERSION 3 #-}\ncontains("ab", "a")', 'other');
    service.validateTextDocument(a);
    service.validateTextDocument(b);
    assert.ok(service.signatureHelp(a, at(a, '"a"')).signatures.length);
    assert.equal(service.signatureHelp(b, at(b, '"a"')).signatures.length, 0);
});
