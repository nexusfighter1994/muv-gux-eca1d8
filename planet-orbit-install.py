"""Fail closed on changed compiler or stage anchors. No changes to saved beats."""
MARK = '/* vf-custom:planet-orbit-v1 */'
HOOK = MARK + 'hat=require("./vf-custom/planet-orbit.cjs").wrap(hat);'
ANCHORS = (
    'function hat({world:e,beat:t,style:r,timing:n,assets:o={},width:i=1920,height:a=1080,fps:s=uys,camAdjust:c=null,jobSeed:l=""})',
    'ee=hat({world:F,beat:S,style:i.recipe,timing:',
    'anchors:{launch_pad:[0,0,0],low_orbit:[0,400,0],high_orbit:[0,1300,0],moon:[9e3,2600,-15e3],overview:[0,0,0]}',
    'planet:{label:"Planet or moon",variants:["earth","moon","mars"],mover:"static"}',
)

def patch_node(text):
    if any(text.count(a) != 1 for a in ANCHORS):
        raise RuntimeError('Planet compiler changed: review orbit routing')
    if MARK in text:
        if text.count(MARK) != 1 or text.count(HOOK) != 1:
            raise RuntimeError('Planet orbit hook drift')
        return text
    return text + '\n' + HOOK + '\n'
