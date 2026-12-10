"""Recommend a Mods= order from the enabled mods' local Build 42 metadata."""
import heapq
import re

FIELDS = ('require', 'loadModAfter', 'loadModBefore', 'incompatible')
BUILD42 = re.compile(r'42(?:\.(\d{1,3}))?(?:\.\d+)?')


def build_minor(value):
    match = BUILD42.fullmatch(str(value or ''))
    return int(match[1] or 0) if match else None


def read_rules(path, root, setting, mod_id):
    try:
        if path.resolve() != path or not path.is_relative_to(root) or path.stat().st_size > 100_000:
            return None
        text = path.read_text(encoding='utf-8-sig', errors='replace')
        ident = mod_id(setting(text, 'id'))
        rules = {}
        for field in FIELDS:
            items = re.split(r'[,;]', setting(text, field) or '')
            rules[field] = tuple(dict.fromkeys(item.strip().lstrip('\\') for item in items if item.strip().lstrip('\\')))
        return ident, rules
    except (OSError, ValueError):
        return None


def scan(roots, version, setting, mod_id):
    """Skip conflicting definitions when an exact build or unique source cannot be established."""
    minor = build_minor(version)
    found = {}
    ambiguous = set()
    for root in roots:
        if root.resolve() != root or not root.is_dir():
            continue
        for folder in sorted(root.iterdir()):
            if not folder.is_dir() or folder.resolve() != folder:
                continue
            versioned = [(build_minor(child.name), child) for child in folder.iterdir() if child.is_dir()]
            common = folder / 'common/mod.info'
            if minor is not None:
                available = [(score, child) for score, child in versioned if score is not None and score <= minor]
                highest = max((score for score, _ in available), default=None)
                candidates = [child / 'mod.info' for score, child in available if score == highest] or [common]
                candidates = [path if path.is_file() else common for path in candidates]
            else:
                candidates = [common, *(child / 'mod.info' for score, child in versioned if score is not None)]

            definitions = [record for path in candidates if (record := read_rules(path, root, setting, mod_id)) is not None]
            if definitions and any(record != definitions[0] for record in definitions):
                ambiguous.update(ident for ident, _ in definitions)
                continue
            for ident, rules in definitions:
                if ident in found and found[ident] != rules:
                    ambiguous.add(ident)
                else:
                    found[ident] = rules
    for ident in ambiguous:
        found.pop(ident, None)
    return found, ambiguous


def recommend(order, metadata, ambiguous):
    tokens = [token.lstrip('\\') for token in order]
    positions = {}
    for position, token in enumerate(tokens):
        positions.setdefault(token, []).append(position)

    edges = set()
    missing = {}
    conflicts = set()
    for ident in positions:
        if ident not in metadata:
            continue
        rules = metadata[ident]
        missing[ident] = [dep for dep in rules['require'] if dep not in positions]
        edges.update((other, ident) for other in (*rules['require'], *rules['loadModAfter']) if other in positions)
        edges.update((ident, other) for other in rules['loadModBefore'] if other in positions)
        conflicts.update(tuple(sorted((ident, other))) for other in rules['incompatible'] if other in positions)

    prerequisites = [set() for _ in tokens]
    followers = [set() for _ in tokens]
    for earlier, later in edges:
        prerequisites[positions[later][0]].add(positions[earlier][-1])
    for indices in positions.values():
        for earlier, later in zip(indices, indices[1:]):
            prerequisites[later].add(earlier)
    for later, required in enumerate(prerequisites):
        for earlier in required:
            followers[earlier].add(later)

    available = [position for position, required in enumerate(prerequisites) if not required]
    heapq.heapify(available)
    sorted_positions = []
    while available:
        earlier = heapq.heappop(available)
        sorted_positions.append(earlier)
        for later in followers[earlier]:
            prerequisites[later].remove(earlier)
            if not prerequisites[later]:
                heapq.heappush(available, later)

    cycle = []
    if len(sorted_positions) != len(order):
        position = next(index for index, required in enumerate(prerequisites) if required)
        visited = {}
        while position not in visited:
            visited[position] = len(visited)
            position = min(prerequisites[position])
        actual = list(visited)[visited[position]:]
        cycle = [tokens[index] for index in [position, *actual[:0:-1], position]]

    return {
        'order': order if cycle else [order[position] for position in sorted_positions],
        'rules': len(edges),
        'missing': {ident: dependencies for ident, dependencies in missing.items() if dependencies},
        'conflicts': sorted(conflicts),
        'cycle': cycle,
        'ambiguous': [ident for ident in positions if ident in ambiguous],
        'unknown': [ident for ident in positions if ident not in metadata and ident not in ambiguous],
    }
