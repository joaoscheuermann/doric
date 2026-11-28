// A test fixture's host part (S83b, M7): a core that serves no service and
// only connects, so a platform with `platformKeys` boots it once the staged
// `sqlite` (the backends tier) is active and the platform's keys are read.
// Spawned by the staged copy's `host/command.json`; `bundle` resolves from
// the workspace's `node_modules`.

import { runBundle } from 'bundle/host';

runBundle({ activate: () => {} });
