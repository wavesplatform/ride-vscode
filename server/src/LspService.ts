import {
    CompletionItem,
    CompletionItemKind,
    CompletionList,
    Definition,
    Diagnostic,
    DiagnosticSeverity,
    Location,
    Position,
    Range,
    SignatureHelp,
    TextDocument
} from 'vscode-languageserver-types';
import {parseAndCompile, scriptInfo} from '@waves/ride-js';
import {Analysis} from './analysis';
import * as utils from './utils';
import {suggestions, TPosition} from "./context";
import {IFileContentProvider} from "./FileContentProvider";

const noRangeError = (msg: string) => ({
    range: Range.create(
        Position.create(0, 0),
        Position.create(0, 0)
    ),
    severity: DiagnosticSeverity.Error,
    message: msg
});

export class LspService {
    constructor(private fileContentProvider?: IFileContentProvider) {
    };

    public static TextDocument = TextDocument;

    private readImport(uri: string, documentUri: string): string | undefined {
        try {
            return this.fileContentProvider?.getContent(uri, documentUri);
        } catch {
            return undefined;
        }
    }

    // IDE workers recreate documents and may reuse version numbers. Keep a
    // bounded set of validated snapshots, checking the actual source on reads.
    private snapshots = new Map<string, {text: string, analysis: Analysis, version?: number, token?: boolean}>();

    private analysis(document: TextDocument): Analysis {
        const cached = this.snapshots.get(document.uri);
        if (cached && cached.text === document.getText()) {
            suggestions.updateSuggestions(cached.version, cached.token);
            return cached.analysis;
        }
        return this.analyze(document).analysis;
    }

    public validateTextDocument(document: TextDocument, libraries?: Record<string, string>): Diagnostic[] {
        return this.analyze(document, libraries).diagnostics;
    }

    private analyze(document: TextDocument, libraries?: Record<string, string>) {
        const text = document.getText();
        const diagnostics: Diagnostic[] = [];
        let analysis = new Analysis(text);
        let version: number | undefined;
        let token: boolean | undefined;
        try {
            const info = scriptInfo(text);
            if ('error' in info) {
                suggestions.updateSuggestions();
                diagnostics.push(noRangeError(info.error));
            } else {
                const {stdLibVersion, scriptType, imports} = info;
                version = stdLibVersion;
                token = scriptType === 2;
                suggestions.updateSuggestions(version, token);
                if (libraries === undefined) {
                    libraries = {};
                    for (const uri of imports) {
                        const content = this.readImport(uri, document.uri);
                        if (content === undefined) {
                            diagnostics.push(noRangeError(`Failed to resolve file "${uri}"`));
                        } else {
                            libraries[uri] = content;
                        }
                    }
                }
                const result = parseAndCompile(text, 3, false, false, libraries);
                if ('error' in result) {
                    diagnostics.push(noRangeError(result.error));
                } else {
                    analysis = new Analysis(text, result.exprAst ?? result.dAppAst, libraries);
                    for (const {posStart, posEnd, msg} of result.errorList) {
                        diagnostics.push({
                            range: Range.create(document.positionAt(posStart), document.positionAt(posEnd)),
                            severity: DiagnosticSeverity.Error,
                            message: msg
                        });
                    }
                }
            }
        } catch (error) {
            diagnostics.push(noRangeError(error instanceof Error ? error.message : String(error)));
        }
        this.snapshots.delete(document.uri);
        if (this.snapshots.size >= 16) this.snapshots.delete(this.snapshots.keys().next().value!);
        this.snapshots.set(document.uri, {text, analysis, version, token});
        return {analysis, diagnostics};
    }

    public completion(document: TextDocument, position: Position) {
        const offset = document.offsetAt(position);
        const text = document.getText();
        const info = scriptInfo(text);
        if ('error' in info) suggestions.updateSuggestions();
        else suggestions.updateSuggestions(info.stdLibVersion, info.scriptType === 2);
        const character = text.substring(offset - 1, offset);
        const line = document.getText({start: {line: position.line, character: 0}, end: position});
        const p: TPosition = {row: position.line, col: position.character + 1};

        utils.ctx.updateContext(text);

        let result: CompletionItem[] = [];
        try {
            let wordBeforeDot = line.match(/([a-zA-z0-9_]+)\.[a-zA-z0-9_]*\b$/);     // get text before dot (ex: [tx].test)
            let firstWordMatch = (/([a-zA-z0-9_]+)\.[a-zA-z0-9_.]*$/gm).exec(line) || [];
            switch (true) {
                case (character === '.' || wordBeforeDot !== null):                 //auto completion after clicking on a dot
                    let inputWord = (wordBeforeDot === null)                        //get word before dot or last word in line
                        ? (utils.getLastArrayElement(line.match(/\b(\w*)\b\./g))).slice(0, -1)
                        : wordBeforeDot[1];

                    //TODO Make fashionable humanly
                    if (firstWordMatch.length >= 2 && utils.ctx.getVariable(firstWordMatch[1])) {
                        result = [
                            ...utils.getCompletionResult((firstWordMatch[0] || '').split('.')),
                            ...utils.checkPostfixFunction(inputWord).map(({name}) => ({label: name}))
                        ];
                    }
                    break;
                //auto completion after clicking on a colon or pipe
                case (line.match(/([a-zA-z0-9_]+)[ \t]*[|:][ \t]*[a-zA-z0-9_]*$/) !== null):
                    result = utils.getColonOrPipeCompletionResult(text, p);
                    break;
                case (['@'].indexOf(character) !== -1):
                    result = [
                        {label: 'Callable', kind: CompletionItemKind.Interface},
                        {label: 'Verifier', kind: CompletionItemKind.Interface}
                    ];
                    break;
                default:
                    result = utils.getCompletionDefaultResult(p);
                    break;
            }
        } catch (e) {
            // console.error(e);
        }

        return {
            isIncomplete: false,
            items: result
        } as CompletionList;
    }

    public hover(document: TextDocument, position: Position) {
        const inferred = this.analysis(document).hover(document.offsetAt(position));
        const match = (/[a-zA-z0-9_]+\.[a-zA-z0-9_.]*$/gm)
            .exec(document.getText({start: {line: position.line, character: 0}, end: position}));
        const line = document.getText().split('\n')[position.line] || '';
        const word = utils.getWordByPos(line, position.character);
        if (!inferred) utils.ctx.updateContext(document.getText());
        return {contents: utils.getHoverResult(word, (match ? match[0] : '').split('.'), inferred)};
    }

    public definition(document: TextDocument, position: Position): Definition | null {
        const target = this.analysis(document).definition(document.offsetAt(position));
        if (!target) return null;
        return Location.create(document.uri, Range.create(
            document.positionAt(target.posStart), document.positionAt(target.posEnd)
        ));
    }

    public signatureHelp(document: TextDocument, position: Position): SignatureHelp {
        const call = this.analysis(document).callAt(document.offsetAt(position));
        if (!call) return {signatures: []};
        const signatures = call.signature ? [call.signature] : utils.getSignatureHelpResult(call.name, call.postfix);
        if (!signatures.length) return {signatures: []};
        return {activeParameter: call.parameter, activeSignature: 0, signatures};
    }

    public completionResolve(item: CompletionItem) {
        return item;
    }

}

