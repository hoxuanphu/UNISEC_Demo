type Environment = {
  search: string;
};

function browserEnvironment(): Environment {
  return {
    search: location.search
  };
}

/**
 * Operational maps open in 2D. Terrain inspection remains an explicit choice.
 */
export function defaultMapMode(environment: Environment = browserEnvironment()): '2d' | '3d' {
  const requested = new URLSearchParams(environment.search).get('map');
  if (requested === '2d' || requested === '3d') return requested;
  return '2d';
}
