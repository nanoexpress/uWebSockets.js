'use strict';

/* A function of source text: V8 is fastest with names that stand in the code. Undefined where code from strings is not
 * allowed (--disallow-code-generation-from-strings) */
function compile(...parametersAndBody) {
  try {
    return new Function(...parametersAndBody);
  } catch {
    return undefined;
  }
}

module.exports = { compile };
