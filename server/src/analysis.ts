import {parseAndCompile, IFunc, IFunctionCall, ILet, IName, IPos, TExprResultType, TNode} from '@waves/ride-js';
import {SignatureInformation} from 'vscode-languageserver-types';

function children(node: TNode): TNode[] {
    switch (node.type) {
        case 'SCRIPT':
        case 'FUNC':
        case 'LET':
        case 'MATCH_CASE': return [node.expr];
        case 'BLOCK': return [node.dec, node.body];
        case 'DAPP': return [...node.decList, ...node.annFuncList];
        case 'ANNOTATEDFUNC': return [...node.annList, node.func];
        case 'FUNCTION_CALL': return node.args;
        case 'GETTER': return [node.ref];
        case 'IF': return [node.cond, node.ifTrue, node.ifFalse];
        case 'MATCH': return [node.expr, ...node.cases];
        default: return [];
    }
}

function typeName(type?: TExprResultType): string {
    if (!type) return '';
    if ('listOf' in type) return `List[${typeName(type.listOf)}]`;
    if ('unionTypes' in type) return type.unionTypes.map(typeName).join(' | ');
    return type.type;
}

function identifier(node: TNode): IName | undefined {
    switch (node.type) {
        case 'REF': return {...node, value: node.name};
        case 'GETTER': return node.field;
        case 'LET':
        case 'FUNC':
        case 'FUNCTION_CALL': return node.name;
        default: return undefined;
    }
}

export class Analysis {
    private nodes: TNode[] = [];

    constructor(private text: string, root?: TNode, private libraries?: Record<string, string>) {
        const stack = root ? [root] : [];
        while (stack.length) {
            const node = stack.pop();
            if (!node) continue;
            this.nodes.push(node);
            stack.push(...children(node));
        }
    }

    private source(pos: IPos) {
        return this.text.slice(pos.posStart, pos.posEnd);
    }

    // Generated calls (operators, list constructors) and expanded imports can
    // span unrelated source text. Only expose identifiers present in the file.
    private at(offset: number) {
        return this.nodes.find(node => {
            const id = identifier(node);
            return id && id.posStart <= offset && offset <= id.posEnd && this.source(id) === id.value;
        });
    }

    private declaration(node: TNode) {
        const name = identifier(node)?.value;
        const pos = node.ctx?.find(c => c.name === name && c.posStart >= 0);
        if (!pos) return;
        return this.nodes.find((n): n is IFunc | ILet =>
            (n.type === 'LET' || n.type === 'FUNC') && n.posStart === pos.posStart &&
            n.name.value === name && this.source(n.name) === name);
    }

    definition(offset: number): IPos | undefined {
        const node = this.at(offset);
        if (!node || (node.type !== 'REF' && node.type !== 'FUNCTION_CALL')) return;
        const name = identifier(node)!.value;
        const pos = this.declaration(node)?.name ?? node.ctx?.find(c => c.name === name);
        if (pos && pos.posStart >= 0 && this.source(pos) === name) return pos;
        // Invocation arguments are omitted from the compiler's context.
        for (const n of this.nodes) {
            if (n.type === 'ANNOTATEDFUNC' && n.posStart <= offset && offset < n.posEnd) {
                return n.annList.flatMap(a => a.argList).find(arg => arg.value === name);
            }
        }
        return;
    }

    private signature(func: IFunc, postfix = false): SignatureInformation {
        const parameters = func.argList.slice(postfix ? 1 : 0).map(({argName}) => {
            // Union and generic argument types have different compiler shapes.
            const label = this.text.slice(argName.posStart, func.expr.posStart).split(/[,)]/, 1)[0].trim();
            return {label};
        });
        const result = typeName(func.expr?.resultType);
        const label = `${func.name.value}(${parameters.map(p => p.label).join(', ')})`;
        return {label: result ? label + ': ' + result : label, parameters};
    }

    hover(offset: number) {
        const node = this.at(offset);
        if (!node) {
            for (const n of this.nodes) {
                if (n.type !== 'FUNC') continue;
                const index = n.argList.findIndex(({argName}) =>
                    argName.posStart <= offset && offset <= argName.posEnd);
                if (index >= 0) return '`' + this.signature(n).parameters![index].label + '`';
            }
            return;
        }
        const func = node.type === 'FUNC' ? node : node.type === 'FUNCTION_CALL' ? this.declaration(node) : undefined;
        if (func?.type === 'FUNC') return '`' + this.signature(func).label + '`';
        const type = node.type === 'LET' ? node.expr?.resultType : node.resultType;
        const result = typeof type === 'string' ? type : typeName(type);
        if (result && result !== 'Nothing') return `**${identifier(node)!.value}**: ${result}`;
        return;
    }

    private recoverSignature(start: number, name: string, postfix: boolean) {
        const before = this.text.slice(0, start);
        if (!before.includes('func ') || !before.includes(name)) return;
        // A trailing comma can erase even preceding declarations from the
        // recovered AST. Resolve the name against a temporary empty call.
        try {
            const text = before + name + '()';
            const result = parseAndCompile(text, 3, false, false, this.libraries);
            if ('error' in result) return;
            const repaired = new Analysis(text, result.exprAst ?? result.dAppAst);
            const call = repaired.at(start);
            const func = call && repaired.declaration(call);
            if (func?.type === 'FUNC') return repaired.signature(func, postfix);
        } catch {
            // Incomplete scripts may also be missing enclosing blocks.
        }
        return;
    }

    callAt(offset: number) {
        // Recovery can discard the entire unfinished call. Track delimiters
        // separately so nested arguments and commas in strings stay local.
        const stack: {start: number, parameter: number}[] = [];
        const tokens = /"(?:\\.|[^"\\])*"?|#[^\r\n]*|[()[\]{},]/g;
        const prefix = this.text.slice(0, offset);
        let token;
        while ((token = tokens.exec(prefix))) {
            const top = stack[stack.length - 1];
            if ('([{'.includes(token[0])) stack.push({start: token.index, parameter: 0});
            else if (')]}'.includes(token[0])) stack.pop();
            else if (token[0] === ',' && top) top.parameter++;
        }
        const frame = stack.reverse().find(f => prefix[f.start] === '(' &&
            /[a-zA-Z_]\w*\s*$/.test(prefix.slice(0, f.start)));
        if (!frame) return;
        const before = prefix.slice(0, frame.start);
        const match = /([a-zA-Z_]\w*)\s*$/.exec(before);
        if (!match || /\bfunc\s+$/.test(before.slice(0, match.index))) return;
        const call = this.nodes.find((n): n is IFunctionCall =>
            n.type === 'FUNCTION_CALL' && n.name?.posStart === match.index && n.name.value === match[1]);
        const postfix = /\.\s*$/.test(before.slice(0, match.index));
        const func = call ? this.declaration(call) : undefined;
        const args = call?.args.slice(postfix ? 1 : 0);
        const active = args?.findIndex(arg => arg.posStart <= offset && offset <= arg.posEnd);
        const signature = call
            ? (func?.type === 'FUNC' ? this.signature(func, postfix) : undefined)
            : this.recoverSignature(match.index, match[1], postfix);
        return {
            name: call?.name.value ?? match[1],
            postfix,
            parameter: active !== undefined && active >= 0 ? active : frame.parameter,
            signature
        };
    }
}
