"""Allow the exact Surplus Vision model validated by the 2026-11-04 comparison."""
# 2026.12.08.13: predicate LCt (2026.11.27.14: D_t), body unchanged.

ORIGINAL = 'function LCt(e){let t=String(e||"").trim().toLowerCase().split("/").at(-1);return!t||/(?:tts|audio|transcrib|image|embedding|search|moderation)/.test(t)||/^o(?:1|3)-(?:mini|preview)(?:-|$)/.test(t)||/^(?:deepseek(?:-|$)|gpt-3\\.5(?:-|$))/.test(t)?"no":/^(?:gpt-(?:4o|4\\.1|[56](?:\\.\\d+)?)(?:[.\\-]|$)|o[134](?:-|$)|gemini-(?:1\\.5|2|3)|claude-(?:3|sonnet|opus|haiku))/.test(t)||/^glm-(?:4(?:\\.\\d+)?v|5(?:[.\\-]|$))/.test(t)||/^(?:qwen(?:\\d+(?:\\.\\d+)?)?-vl|qvq)(?:[.\\-:]|$)/.test(t)||/^llama-(?:3\\.2-.*-vision|4-(?:scout|maverick))(?:[.\\-:]|$)/.test(t)||/^(?:pixtral|mistral-(?:small-3(?:\\.\\d+)?|medium-3))(?:[.\\-:]|$)/.test(t)||/^grok-(?:(?:[\\w.\\-]+-)?vision|4)(?:[.\\-:]|$)/.test(t)||/^(?:gemma-3|kimi-vl|minicpm-v)(?:[.\\-:]|$)|^(?:internvl|llava)/.test(t)||/^phi-(?:[\\w.\\-]+-)?(?:vision|multimodal)(?:[.\\-:]|$)/.test(t)?"yes":"unknown"}'
PATCHED = 'function LCt(e){let t=String(e||"").trim().toLowerCase().split("/").at(-1);if(t==="deepseek-v4.1-flash")return"yes";return!t||/(?:tts|audio|transcrib|image|embedding|search|moderation)/.test(t)||/^o(?:1|3)-(?:mini|preview)(?:-|$)/.test(t)||/^(?:deepseek(?:-|$)|gpt-3\\.5(?:-|$))/.test(t)?"no":/^(?:gpt-(?:4o|4\\.1|[56](?:\\.\\d+)?)(?:[.\\-]|$)|o[134](?:-|$)|gemini-(?:1\\.5|2|3)|claude-(?:3|sonnet|opus|haiku))/.test(t)||/^glm-(?:4(?:\\.\\d+)?v|5(?:[.\\-]|$))/.test(t)||/^(?:qwen(?:\\d+(?:\\.\\d+)?)?-vl|qvq)(?:[.\\-:]|$)/.test(t)||/^llama-(?:3\\.2-.*-vision|4-(?:scout|maverick))(?:[.\\-:]|$)/.test(t)||/^(?:pixtral|mistral-(?:small-3(?:\\.\\d+)?|medium-3))(?:[.\\-:]|$)/.test(t)||/^grok-(?:(?:[\\w.\\-]+-)?vision|4)(?:[.\\-:]|$)/.test(t)||/^(?:gemma-3|kimi-vl|minicpm-v)(?:[.\\-:]|$)|^(?:internvl|llava)/.test(t)||/^phi-(?:[\\w.\\-]+-)?(?:vision|multimodal)(?:[.\\-:]|$)/.test(t)?"yes":"unknown"}'

def patch_node(source):
    old, new = source.count(ORIGINAL), source.count(PATCHED)
    if (old, new) == (0, 1):
        return source
    if (old, new) != (1, 0):
        raise RuntimeError('Vision model capability predicate is missing, changed or ambiguous')
    return source.replace(ORIGINAL, PATCHED, 1)
