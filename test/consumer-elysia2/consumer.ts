// The root entry's objects must be assignable to the /elysia2 API: its declarations
// share the root entry's types instead of carrying their own copy of every module
// ("Two different types with this name exist").
import { Elysia } from "elysia";
import { createFlagsCore, type FlagsCore } from "@xtandard/flags";
import { flagsElysia, flagsPanel, type FlagsElysiaOptions } from "@xtandard/flags/elysia2";
import { createMemoryStorage } from "@xtandard/flags/storage/memory";

const core: FlagsCore = createFlagsCore({ sourceStorage: createMemoryStorage() });

const options: FlagsElysiaOptions = { prefix: "/flags", core };
new Elysia().use(flagsElysia(options));
new Elysia().mount("/flags", flagsPanel({ basePath: "/flags", core }));
