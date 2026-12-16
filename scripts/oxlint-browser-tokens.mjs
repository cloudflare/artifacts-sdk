// An oxlint JS plugin for this repo's browser code (see oxlint.config.ts).
//
// `no-fixed-authorization`: an `Authorization` value written into browser code
// ships to every visitor. It flags a fixed string: `'Bearer alice'`, a template
// without `${}`, or any fixed value of an `Authorization` key. Only `Bearer`
// counts outside that key, as UI text says "Basic" and "Token". A value built at
// run time (`Bearer ${await getSessionToken()}`) passes: no lint can tell a
// session token from a constant behind a variable, so this keeps only the
// repo's own examples from showing the pattern.

const BEARER = /^\s*bearer\s+\S/i;

/** The text of a string literal or a template without expressions, else null. */
function fixedText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('');
  }
  return null;
}

function keyName(property) {
  const { key } = property;
  if (key?.type === 'Identifier' && !property.computed) {
    return key.name;
  }
  return fixedText(key);
}

const MESSAGE =
  'A fixed Authorization value in browser code ships to every visitor. Read the session on the server (a cookie, or Cloudflare Access), or fetch the token at run time.';

const noFixedAuthorization = {
  meta: { type: 'problem', docs: { description: 'Disallow a fixed Authorization value in browser code' } },
  create(context) {
    const reported = new Set();
    const report = (node) => {
      if (!reported.has(node)) {
        reported.add(node);
        context.report({ node, message: MESSAGE });
      }
    };
    const checkString = (node) => {
      const text = fixedText(node);
      if (text !== null && BEARER.test(text)) {
        report(node);
      }
    };
    return {
      Literal: checkString,
      TemplateLiteral: checkString,
      Property(node) {
        const value = fixedText(node.value);
        if (value !== null && value.trim() !== '' && keyName(node)?.toLowerCase() === 'authorization') {
          report(node.value);
        }
      },
    };
  },
};

export default {
  meta: { name: 'artifacts' },
  rules: { 'no-fixed-authorization': noFixedAuthorization },
};
