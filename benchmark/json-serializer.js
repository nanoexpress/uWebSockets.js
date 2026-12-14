'use strict';

/* The serializer that was measured for uWS.json and not shipped (benchmark/optimizations/json.md, "Serializer"): a
 * JSON Schema compiled to JavaScript that writes the text, as fast-json-stringify does. Kept for the numbers to be
 * reproduced: SERIALIZER=benchmark/json-serializer.js SERIALIZER_NAME=generated node benchmark/json.js stringify
 *
 * serializer(schema)(value) is JSON.stringify(restrict(value, schema)), where restrict keeps, of an object the schema
 * describes with properties, the declared properties (value[key] !== undefined) in the order of the schema, then the
 * others only when additionalProperties allows them; maps the items of an array; leaves everything else as it is. A
 * schema without properties or items at its root gives JSON.stringify itself. */
const ESCAPE = /[\u0000-\u001f"\\\ud800-\udfff]/;
function str(s) { return s.length < 64 && !ESCAPE.test(s) ? '"' + s + '"' : JSON.stringify(s); }

function serializer(schema) {
    const functions = [];
    const defs = new Map();
    const root = schema;
    function resolve(s) {
        while (s && typeof s === 'object' && s.$ref) {
            let target = root;
            for (const part of s.$ref.slice(2).split('/')) target = target[part.replace(/~1/g, '/').replace(/~0/g, '~')];
            s = target;
        }
        return s;
    }
    /* the name of the function that writes a value by s */
    function fn(s) {
        s = resolve(s);
        if (defs.has(s)) return defs.get(s);
        const name = 'f' + functions.length;
        defs.set(s, name);
        functions.push(null);
        const index = functions.length - 1;
        functions[index] = `function ${name}(v){${body(s)}}`;
        return name;
    }
    function value(s, x) {
        s = resolve(s);
        const t = s && s.type;
        if (t === 'string') return `(typeof ${x}==='string'?S(${x}):J(${x}))`;
        if (t === 'number' || t === 'integer') return `(typeof ${x}==='number'&&${x}===${x}&&${x}!==Infinity&&${x}!==-Infinity?''+${x}:J(${x}))`;
        if (t === 'boolean') return `(${x}===true?'true':${x}===false?'false':J(${x}))`;
        if (t === 'null') return `(${x}===null?'null':J(${x}))`;
        if ((t === 'object' && s.properties) || (t === 'array' && s.items)) return `${fn(s)}(${x})`;
        return `J(${x})`;
    }
    function body(s) {
        if (s.type === 'array') {
            return `if(!Array.isArray(v))return J(v);const n=v.length;if(n===0)return'[]';let o='['+${item(s.items, 'v[0]')};for(let i=1;i<n;i++)o+=','+${item(s.items, 'v[i]')};return o+']'`;
        }
        const keys = Object.keys(s.properties);
        let code = `if(typeof v!=='object'||v===null||Array.isArray(v)||typeof v.toJSON==='function')return J(v);let o='{',x;`;
        keys.forEach((k) => {
            const prefix = JSON.stringify(JSON.stringify(k) + ':');
            code += `x=v[${JSON.stringify(k)}];if(x!==undefined){const w=${value(s.properties[k], 'x')};if(w!==undefined)o+=(o.length>1?',':'')+${prefix}+w}`;
        });
        if (s.additionalProperties !== undefined && s.additionalProperties !== false) {
            const declared = JSON.stringify(Object.fromEntries(keys.map((k) => [k, 1])));
            code += `const D=${declared};for(const k in v){if(!Object.prototype.hasOwnProperty.call(v,k)||Object.prototype.hasOwnProperty.call(D,k))continue;x=v[k];const w=${s.additionalProperties === true ? 'J(x)' : value(s.additionalProperties, 'x')};if(w!==undefined)o+=(o.length>1?',':'')+S(k)+':'+w}`;
        }
        return code + `return o+'}'`;
    }
    /* an item: undefined, a function or a symbol is null, as JSON.stringify writes them in arrays */
    function item(s, x) {
        return `(${x}===undefined||typeof ${x}==='function'||typeof ${x}==='symbol'?'null':${value(s, x)})`;
    }
    const r = resolve(schema);
    if (!r || !((r.type === 'object' && r.properties) || (r.type === 'array' && r.items))) return JSON.stringify;
    const entry = fn(schema);
    const source = `'use strict';${functions.join('\n')}\nreturn ${entry};`;
    return new Function('S', 'J', source)(str, JSON.stringify);
}
module.exports = { serializer };
