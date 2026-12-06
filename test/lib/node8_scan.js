// SPDX-License-Identifier: MIT
'use strict';
// Lightweight JS lexer + Node 8.16.2 feature scan (CLAUDE.md "Node 8 rules").
// Copied from mgu-lampa test/lib/node8_scan.js (MIT, ours); added: BigInt, top-level await.
// It strips comments, strings and template text, recognises regex literals,
// and reports syntax/library features that Node 8.16.2 lacks. It is a
// heuristic guard on top of `node --check`, not a parser.

const PUNCT = ['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '??=', '&&=', '||=',
    '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=',
    '&=', '|=', '^=', '<<', '>>', '**'];
const KEYWORDS_BEFORE_REGEX = ['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'];

function isIdStart(c) { return /[A-Za-z_$\u00a0-\uffff]/.test(c); }
function isIdPart(c) { return /[A-Za-z0-9_$\u00a0-\uffff]/.test(c); }

// Returns [{t:'id'|'num'|'str'|'tpl'|'re'|'p', v, line, pos}]
function tokenize(src) {
    const out = [];
    let i = 0, line = 1;
    const braceStack = []; // for templates: 'tpl' marks a ${ ... } level
    const prevSignificant = () => out.length ? out[out.length - 1] : null;
    const regexAllowed = () => {
        const p = prevSignificant();
        if (!p) return true;
        if (p.t === 'num' || p.t === 'str' || p.t === 'tpl' || p.t === 're') return false;
        if (p.t === 'id') return KEYWORDS_BEFORE_REGEX.indexOf(p.v) >= 0;
        return !(p.v === ')' || p.v === ']' || p.v === '}' || p.v === '++' || p.v === '--');
    };
    function readTemplate(start) {
        // at src[i] after '`' or after '}' closing a ${}
        let text = '';
        while (i < src.length) {
            const c = src[i];
            if (c === '\\') { text += src.substr(i, 2); i += 2; continue; }
            if (c === '\n') line++;
            if (c === '`') { i++; out.push({ t: 'tpl', v: text, line: line, pos: start }); return; }
            if (c === '$' && src[i + 1] === '{') {
                i += 2;
                out.push({ t: 'tpl', v: text, line: line, pos: start });
                out.push({ t: 'p', v: '${', line: line, pos: i - 2 });
                braceStack.push('tpl');
                return;
            }
            text += c;
            i++;
        }
        throw new Error('unterminated template at line ' + line);
    }
    while (i < src.length) {
        const c = src[i], start = i;
        if (c === '\n') { line++; i++; continue; }
        if (/\s/.test(c)) { i++; continue; }
        if (c === '#' && i === 0 && src[1] === '!') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') {
            const end = src.indexOf('*/', i + 2);
            if (end < 0) throw new Error('unterminated comment at line ' + line);
            for (let k = i; k < end; k++) if (src[k] === '\n') line++;
            i = end + 2;
            continue;
        }
        if (c === '"' || c === "'") {
            let v = '';
            i++;
            while (i < src.length && src[i] !== c) {
                if (src[i] === '\\') { if (src[i + 1] === '\n') line++; v += src.substr(i, 2); i += 2; continue; }
                if (src[i] === '\n') throw new Error('newline in string at line ' + line);
                v += src[i++];
            }
            i++;
            out.push({ t: 'str', v: v, line: line, pos: start });
            continue;
        }
        if (c === '`') { i++; readTemplate(start); continue; }
        if (c === '}' && braceStack.length && braceStack[braceStack.length - 1] === 'tpl') {
            braceStack.pop();
            out.push({ t: 'p', v: '}', line: line, pos: i, tplEnd: true });
            i++;
            readTemplate(start);
            continue;
        }
        if (c === '/' && regexAllowed()) {
            let v = '/', inClass = false;
            i++;
            while (i < src.length) {
                const d = src[i];
                if (d === '\n') throw new Error('newline in regex at line ' + line);
                if (d === '\\') { v += src.substr(i, 2); i += 2; continue; }
                if (d === '[') inClass = true;
                else if (d === ']') inClass = false;
                else if (d === '/' && !inClass) break;
                v += d;
                i++;
            }
            v += '/';
            i++;
            while (i < src.length && /[a-z]/.test(src[i])) v += src[i++];
            out.push({ t: 're', v: v, line: line, pos: start });
            continue;
        }
        if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
            let v = '';
            while (i < src.length && /[0-9A-Za-z_.]/.test(src[i])) {
                if (src[i] === '.' && /[eE]$/.test(v) === false && v.indexOf('.') >= 0 && !/^0[xXbBoO]/.test(v)) break;
                v += src[i++];
                if (/[eE]$/.test(v) && !/^0[xX]/.test(v) && (src[i] === '+' || src[i] === '-')) v += src[i++];
            }
            out.push({ t: 'num', v: v, line: line, pos: start });
            continue;
        }
        if (isIdStart(c) || c === '\\') {
            let v = '';
            while (i < src.length && (isIdPart(src[i]) || src[i] === '\\')) v += src[i++];
            out.push({ t: 'id', v: v, line: line, pos: start });
            continue;
        }
        let p = null;
        for (const cand of PUNCT) if (src.substr(i, cand.length) === cand) { p = cand; break; }
        // `a?.5:b` is a conditional, not optional chaining.
        if (p === '?.' && /[0-9]/.test(src[i + 2] || '')) p = null;
        p = p || c;
        if (p === '{' ) braceStack.push('{');
        else if (p === '}' && braceStack.length) braceStack.pop();
        out.push({ t: 'p', v: p, line: line, pos: start });
        i += p.length;
    }
    return out;
}

// Returns [{rule, line, text}]
function scan(src) {
    const found = [];
    let toks;
    try { toks = tokenize(src); } catch (e) { return [{ rule: 'lexer', line: 0, text: e.message }]; }
    const add = (rule, tok, text) => found.push({ rule: rule, line: tok ? tok.line : 0, text: text || (tok ? tok.v : '') });
    // bracket stack: entries {ch, kind} where kind for '{' is 'object'|'block'|'class'|'tpl'
    const stack = [];
    let pendingClass = false, classDepthWaiting = false;
    for (let k = 0; k < toks.length; k++) {
        const tok = toks[k], prev = toks[k - 1], next = toks[k + 1];
        const isProp = prev && prev.t === 'p' && (prev.v === '.' || prev.v === '?.');
        if (tok.t === 'p') {
            if (tok.v === '?.') add('optional-chaining', tok, '?.');
            if (tok.v === '??' || tok.v === '??=') add('nullish-coalescing', tok, tok.v);
            if (tok.v === '**=') add('exponent-assign', tok, '**=');
            if (tok.v === '&&=' || tok.v === '||=') add('logical-assign', tok, tok.v);
            if (tok.v === '#' && next && next.t === 'id') add('private-field', tok, '#' + next.v);
            if (tok.v === '(' || tok.v === '[' || tok.v === '${') stack.push({ ch: tok.v, kind: tok.v });
            else if (tok.v === '{') {
                let kind = 'block';
                if (classDepthWaiting) { kind = 'class'; classDepthWaiting = false; pendingClass = false; }
                else if (!prev) kind = 'block';
                else if (prev.t === 'p' && ['(', '[', ',', '=', ':', '?', '=>', '...', '||', '&&', '!', '+', '-', '${'].indexOf(prev.v) >= 0) kind = prev.v === '=>' ? 'block-or-object' : 'object';
                else if (prev.t === 'id' && ['return', 'typeof', 'yield', 'await', 'case', 'in', 'of', 'new', 'void', 'delete', 'throw', 'const', 'let', 'var'].indexOf(prev.v) >= 0) kind = 'object';
                stack.push({ ch: '{', kind: kind });
            } else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
                stack.pop();
            } else if (tok.v === '...') {
                const top = stack[stack.length - 1];
                if (top && top.ch === '{' && top.kind === 'object') add('object-spread', tok, '{...}');
            }
            // class body member: `name =`, `name;`, `static name =`
            const top = stack[stack.length - 1];
            if (top && top.kind === 'class' && (tok.v === '=' ) && prev && (prev.t === 'id' || prev.t === 'str' || prev.v === ']')) {
                // only when prev starts a member: preceded by ';', '{', '}', or 'static'
                const before = toks[k - 2];
                if (prev.t !== 'p' && before && ((before.t === 'p' && (before.v === ';' || before.v === '{' || before.v === '}')) || (before.t === 'id' && before.v === 'static'))) add('class-field', prev, prev.v + ' =');
            }
            continue;
        }
        if (tok.t === 'id') {
            if (tok.v === 'class' && !isProp) { pendingClass = true; classDepthWaiting = true; }
            if (!isProp && (tok.v === 'import' || tok.v === 'export') && !(next && next.t === 'p' && next.v === ':')) {
                const top = stack[stack.length - 1];
                if (!(top && top.kind === 'object')) add('esm', tok, tok.v);
            }
            if (isProp && (tok.v === 'flat' || tok.v === 'flatMap') && next && next.v === '(') add('array-flat', tok, '.' + tok.v + '(');
            if (isProp && tok.v === 'fromEntries') add('object-fromEntries', tok, 'Object.fromEntries');
            if (isProp && (tok.v === 'matchAll' || tok.v === 'allSettled' || tok.v === 'replaceAll')) add('es2019plus-api', tok, '.' + tok.v);
            if (isProp && tok.v === 'finally' && next && next.v === '(') add('promise-finally', tok, '.finally(');
            if (tok.v === 'rmSync' || tok.v === 'rm' && isProp && prev && toks[k - 2] && /^(fs|fsp|promises)$/.test(toks[k - 2].v)) add('fs-rm', tok, tok.v);
            if (tok.v === 'globalThis' && !isProp) add('globalThis', tok);
            if (tok.v === 'BigInt' && !isProp) add('bigint', tok, 'BigInt');
            if (tok.v === 'await' && !isProp && !stack.some(e => e.ch === '{' || e.ch === '${')) {
                // heuristic: an await outside every brace is top-level unless `async` precedes it in the statement
                let asyncSeen = false;
                for (let j = k - 1; j >= 0 && !(toks[j].t === 'p' && toks[j].v === ';'); j--) if (toks[j].t === 'id' && toks[j].v === 'async') { asyncSeen = true; break; }
                if (!asyncSeen) add('top-level-await', tok, 'await');
            }
            if (tok.v === 'catch' && next && next.v === '{') add('optional-catch-binding', tok, 'catch {');
            if (tok.v === 'for' && next && next.v === 'await') add('for-await', tok, 'for await');
            if ((tok.v === 'mkdirSync' || tok.v === 'mkdir') && next && next.v === '(') {
                let depth = 0;
                for (let j = k + 1; j < toks.length; j++) {
                    const t2 = toks[j];
                    if (t2.t === 'p' && (t2.v === '(' || t2.v === '[' || t2.v === '{' || t2.v === '${')) depth++;
                    else if (t2.t === 'p' && (t2.v === ')' || t2.v === ']' || t2.v === '}')) { depth--; if (depth === 0) break; }
                    else if (t2.t === 'id' && t2.v === 'recursive') { add('mkdir-recursive', tok, tok.v + '({recursive})'); break; }
                }
            }
            continue;
        }
        if (tok.t === 'num' && tok.v.indexOf('_') >= 0) add('numeric-separator', tok, tok.v);
        if (tok.t === 'num' && /n$/.test(tok.v) && !/^0[xX]/.test(tok.v)) add('bigint', tok, tok.v);
        if (tok.t === 're') {
            if (/\(\?<[^=!]/.test(tok.v)) add('regex-named-group', tok, tok.v.slice(0, 40));
            if (/\\[pP]\{/.test(tok.v) && /u[a-z]*$/.test(tok.v)) add('regex-unicode-property', tok, tok.v.slice(0, 40));
        }
    }
    return found;
}

module.exports = { tokenize: tokenize, scan: scan };
