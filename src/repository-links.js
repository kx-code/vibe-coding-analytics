// Group numbers are local to one snapshot. Project names are display labels only.
export function linkRepositories(report) {
  const groups = new Map();
  for (const project of report.projects) {
    const id = project.t3?.repositoryGroup;
    if (id === undefined) continue;
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid repository group.");
    if (typeof project.group !== "string" || !project.group.trim()) throw new Error("Missing repository device.");
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(project);
  }

  // Validate every group before replacing a previous set of links.
  for (const rows of groups.values()) {
    if (new Set(rows.map((p) => p.group.trim().toLowerCase())).size < 2) {
      throw new Error("A shared repository group must span at least two devices.");
    }
  }

  for (const project of report.projects) {
    if (project.t3) delete project.t3.peers;
  }
  const links = [];
  let distinct = report.projects.length;
  for (const [repositoryGroup, rows] of groups) {
    rows.sort((a, b) => compare(a.group, b.group) || compare(a.name, b.name));
    const members = rows.map(({ group, name }) => ({ device: group, name }));
    rows.forEach((p, i) => {
      p.t3.peers = members.filter((_, j) => j !== i);
    });
    links.push({ repositoryGroup, members });
    distinct -= rows.length - 1;
  }
  report.repositoryLinks = links.sort((a, b) => a.repositoryGroup - b.repositoryGroup);
  report.summary.sharedRepositories = links.length;
  report.summary.distinctProjects = distinct;
  return report;
}

// Keep the order independent of locale and token usage on either device.
function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
