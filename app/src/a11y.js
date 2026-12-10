/* Programme-level label association.
 *
 * The design puts a caption and its control inside a `.field` block rather than
 * wrapping the control in a <label for=...>. Visually fine, but a screen reader
 * then announces "edit text" with no name, and clicking the caption does not
 * focus the field. Re-plumbing every form by hand is a large, risky diff, so
 * this module pairs each `.field` caption with the control it visually labels:
 * it gives the control a stable id and points the caption at it with `for`.
 *
 * Runs once on mount, then again whenever new fields appear (route change,
 * dialog, inline editor) via a childList observer. Attribute writes are not
 * observed, so the pairing cannot feed back on itself.
 */

let seq = 0;

const CONTROL = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), select, textarea, input[type="checkbox"], input[type="radio"]';

function pair(root) {
  if (!root || root.nodeType !== 1) return;
  const scopes = root.classList && root.classList.contains('field') ? [root, ...root.querySelectorAll('.field')] : [...root.querySelectorAll('.field')];
  for (const box of scopes) {
    const caption = [...box.children].find((n) => n.tagName === 'LABEL' && !n.hasAttribute('for'));
    if (!caption) continue;
    const control = box.querySelector(CONTROL);
    if (!control) continue;
    if (!control.id) control.id = `df-field-${++seq}`;
    if (!caption.hasAttribute('for')) caption.setAttribute('for', control.id);
  }
}

export function installFieldLabels(doc = document) {
  const run = () => pair(doc.body);
  run();
  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of rec.addedNodes) if (node.nodeType === 1) pair(node);
    }
  });
  mo.observe(doc.body, { childList: true, subtree: true });
  return () => mo.disconnect();
}
