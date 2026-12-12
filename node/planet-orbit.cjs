'use strict';

// Space overview and launch_pad share the same coordinates. A static planet
// would sit on the launch platform. Only adjust the compiled camera/track input.
function forOrbit(input) {
  const {world, beat} = input || {};
  if (world?.stage !== 'space' || world.mode !== 'persistent_world'
      || !world.id || !beat?.subject || beat.location !== 'overview' || beat.world !== world.id
      || !['hold','spin','highlight','reveal'].includes(beat.action)
      || !Array.isArray(world.subjects)) return input;
  const hero = world.subjects.find(x => x?.id === beat.subject);
  if (hero?.prop !== 'planet') return input;
  return {...input, beat: {...beat, location:'high_orbit'}};
}

function wrap(compile) {
  if (compile.vfPlanetOrbitV1) return compile;
  function compileOrbit(input) {
    const changed = forOrbit(input);
    const result = compile.call(this, changed);
    if (changed !== input) {
      compileOrbit.adjustments++;
      if (result?.meta) result.meta.requestedLocation = input.beat.location;
    }
    return result;
  }
  compileOrbit.adjustments = 0;
  compileOrbit.vfPlanetOrbitV1 = true;
  compileOrbit.original = compile;
  return compileOrbit;
}
module.exports = {forOrbit, wrap};
