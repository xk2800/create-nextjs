// What `upgrade` does with the template check's outdated packages ([{ name, installed, wanted, dev, prefix }]).

// Judged by version number only, the way ^ ranges do it: a new major, or below 1.0 a new minor (below 0.1, a new patch).
export function isBreaking({ installed, wanted }) {
  const [from, to] = [installed, wanted].map((v) => v.split(/[-+]/)[0].split('.').map(Number));
  const significant = from[0] ? 1 : from[1] ? 2 : 3;
  return from.slice(0, significant).some((n, i) => n !== to[i]);
}

// One `bun add` per combination of dev and exact pin, as [{ args }] for execa and for printing.
export function addCommands(packages) {
  const groups = new Map();
  for (const { name, wanted, dev, prefix } of packages) {
    const flags = ['add', ...(dev ? ['-d'] : []), ...(prefix ? [] : ['--exact'])];
    const key = flags.join(' ');
    if (!groups.has(key)) groups.set(key, [...flags]);
    groups.get(key).push(`${name}@${prefix}${wanted}`);
  }
  return [...groups.values()];
}
