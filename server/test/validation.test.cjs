const assert = require('node:assert/strict');
const test = require('node:test');
const { LspService } = require('../out/LspService');
const { FileContentProvider } = require('../out/FileContentProvider');

const document = LspService.TextDocument.create('file:///project/main.ride', 'ride', 1,
    `{-# STDLIB_VERSION 5 #-}
{-# CONTENT_TYPE EXPRESSION #-}
{-# IMPORT lib.ride #-}
testVar`);
const library = `{-# STDLIB_VERSION 5 #-}
{-# CONTENT_TYPE LIBRARY #-}
let testVar = true`;

test('validates imports supplied by the IDE without a provider', () => {
    const service = new LspService();
    assert.deepEqual(service.validateTextDocument(document, { 'lib.ride': library }), []);
    assert.ok(service.validateTextDocument(document, {}).length > 0);
});

test('resolves a relative import from an open VS Code document', () => {
    const lib = LspService.TextDocument.create('file:///project/lib.ride', 'ride', 1, library);
    const service = new LspService(new FileContentProvider({ [lib.uri]: lib }));
    assert.deepEqual(service.validateTextDocument(document), []);
});

test('explicit libraries take precedence and provider errors produce diagnostics', () => {
    let calls = 0;
    const service = new LspService({
        getContent() {
            calls++;
            throw new Error('File missing');
        }
    });
    assert.deepEqual(service.validateTextDocument(document, { 'lib.ride': library }), []);
    assert.equal(calls, 0);
    const diagnostics = service.validateTextDocument(document);
    assert.equal(calls, 1);
    assert.equal(diagnostics[0].message, 'Failed to resolve file "lib.ride"');
});
