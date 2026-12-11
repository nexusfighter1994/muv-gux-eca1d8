"""Apply a model/effort/role-scoped output budget after native Surplus defaults."""
# 2026.12.08.13 names (2026.11.27.14: $p, nOo, nde); the Surplus request builder is otherwise unchanged.
ANCHOR = 'f.model=e.modelOverridden?s:af,Number(f.max_tokens)>0||(f.max_tokens=ZHo(o)),Phe('
PATCHED = ANCHOR.replace(',Phe(', ',/* vf-custom:surplus-vision-budget-v1 */f.max_tokens=__vfCustom.surplusOutputBudget(e,o,r.pipelineId,f.max_tokens),Phe(')


def patch_node(source):
    old, new = source.count(ANCHOR), source.count(PATCHED)
    if (old, new) == (0, 1):
        return source
    if (old, new) != (1, 0):
        raise RuntimeError('Native Surplus output budget fingerprint missing, changed or ambiguous')
    return source.replace(ANCHOR, PATCHED, 1)
