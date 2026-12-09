# JustMC Data

![npm version](https://badge.fury.io/js/@justmc%2Fdata.svg)

Machine-readable data for JustMC Creative Plus: actions, events, game values,
argument types and coding blocks. It also includes item icons for each entry
and generated Markdown documentation in English, Russian and Ukrainian.

All data is extracted automatically from the Creative Plus Kotlin sources.

## Installation

```sh
yarn add @justmc/data
# or
npm install @justmc/data
```

## Usage

```ts
import { actions, events, gameValues, argumentTypes, blocks } from '@justmc/data';
import type { Action, Event, GameValue } from '@justmc/data';
```

| Export | Source file | Contents |
| --- | --- | --- |
| `actions` | `data/actions.json` | Actions with category, subcategory, name, object group and arguments |
| `events` | `data/events.json` | Events |
| `gameValues` | `data/values.json` | Game values with `selector` and menu `category` |
| `argumentTypes` | `data/arguments.json` | Argument type ids |
| `blocks` | `data/blocks.json` | Coding blocks and their menu slots |

The raw JSON files are also published, so you can import them directly, for
example `@justmc/data/data/actions.json`.

### Notes on the data

- Game values use `array` and `map` for collection types.
- A game value's `selector` is `player`, `entity`, `both` or `null`.
- A game value's `category` is `statistic`, `location`, `item`, `info`, `event`
  or `world`. Game values have no subcategories.
- An action's `returns` lists the variable arguments it writes a value to, in
  declaration order, with the written `type`. For example
  `set_variable_raycast_result` returns `hit_location` (`location`),
  `hit_block_location` (`location`), `hit_block_face` (`text`) and
  `hit_entity_uuid` (`text`). The type is `any` when the value's type varies
  or can't be determined, and `plural` is `true` when the argument takes
  several variables. Actions that don't return anything have no `returns`.
- Intentionally empty or default entries are left out of the data, docs and
  icons. They are listed in [`patches/excluded.json`](./patches/excluded.json).

## Repository layout

| Path | Contents |
| --- | --- |
| `data/` | Generated JSON data |
| `icons/` | Generated 300×300 PNG icons, one folder per data type (`actions/`, `events/`, `game_values/`, ...) |
| `icons/extra_icons.json` | Hand-written definitions for extra icons, such as category icons |
| `documentation/<locale>/` | Generated Markdown docs (`en_US`, `ru_RU`, `ua_UA`) |
| `patches/` | Manual overrides applied during extraction (`actions.json`, `enums.json`, `excluded.json`) |
| `scripts/` | Generation scripts |
| `src/` | Package entry point and TypeScript types |

## Development

Requires Node.js 24.22+ and Yarn 1.

### Configuration

Create `local.config.json` in the repository root. It is git-ignored and every
field in it is optional:

```json
{
  "sourceProjectPath": "path/to/justmc-creative-plus",
  "serverCoreProjectPath": "path/to/justmc",
  "localizationProjectPath": "path/to/justmc-localization",
  "gitlabRepositoryUrl": "https://gitlab.com/justmc/justmc"
}
```

- `sourceProjectPath`: read Kotlin sources from a local checkout. This
  replaces `create:cache`.
- `serverCoreProjectPath`: local server core, used to resolve enum values.
- `localizationProjectPath`: read translations from a local checkout of
  justmc-localization (`creative_plus/<locale>.properties`) instead of
  downloading them in `generate:docs`.
- `gitlabRepositoryUrl`: the repository `create:cache` downloads sources from
  when there's no local checkout. Put a `GITLAB_TOKEN` in `.env` if the
  repository is private (see below).

#### GitLab token

`create:cache` reads the source tree and file contents through the GitLab REST
API, so the token only needs the **`read_api`** scope. `read_repository` alone
isn't enough, because it doesn't cover the tree and blob endpoints.

For a private repository, the token's user, or a project access token, needs at
least the **Reporter** role on the project.

```sh
# .env
GITLAB_TOKEN=glpat-...
```

### Generating

Run the full pipeline (typecheck, update data, icons and docs, build):

```sh
yarn generate
```

To refresh data, icons and docs without building, run `yarn update`.

#### Icons

`create:icons` stores the item stack each icon was drawn from inside the PNG,
in a `justmc:itemstack` text chunk. Icons whose item stack hasn't changed are
skipped, so repeated runs take a couple of seconds. Downloaded textures are
cached in `.cache/textures/`. To redraw every icon after changing how they are
rendered, bump `RENDER_VERSION` in
[`scripts/create-icons.ts`](./scripts/create-icons.ts).

#### Documentation

`generate:docs` reads the Creative Plus localization files from the local
checkout set in `localizationProjectPath`. Without one, it downloads them from
[justmc-localization](https://gitlab.com/justmc/justmc-localization/-/tree/master/creative_plus).

### Scripts

Run these with `yarn <script>`:

| Script | Description |
| --- | --- |
| `generate` | Typecheck, run `update`, generate the entry point and build |
| `update` | Refresh the source cache, data, icons and documentation |
| `build` | Bundle the package into `dist/` |
| `typecheck` | Type-check scripts and sources. Scripts run through ts-node without type checking, for speed |
| `clean` | Remove `.cache/` |
| `create:cache` | Download or update the Creative Plus source cache |
| `create:icons` | Generate icons, skipping those that haven't changed |
| `create:index` | Generate `src/index.ts` |
| `extract` | Run the events, values, actions and editor-data extractors |
| `extract:events` | Extract events and their icon metadata |
| `extract:values` | Extract game values, selectors and icon metadata |
| `extract:actions` | Extract actions, arguments and icon metadata |
| `extract:editor-data` | Extract argument types and coding blocks |
| `extract:enums` | Extract enum values into `patches/enums.json` |
| `generate:docs` | Generate localized Markdown documentation |

## License

MIT
