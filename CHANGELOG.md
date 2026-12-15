# Changelog

## [0.15.2](https://github.com/fulgas/claude-a2a/compare/v0.15.1...v0.15.2) (2026-12-15)


### Bug Fixes

* **server:** a task waits for its subagent's background work before it is answered ([#86](https://github.com/fulgas/claude-a2a/issues/86)) ([f0b7886](https://github.com/fulgas/claude-a2a/commit/f0b788683aa1a2a80e8eeebe7fb7151ac154f620))

## [0.15.1](https://github.com/fulgas/claude-a2a/compare/v0.15.0...v0.15.1) (2026-12-15)


### Bug Fixes

* **server:** a task run as a subagent reports its progress ([#84](https://github.com/fulgas/claude-a2a/issues/84)) ([5996a95](https://github.com/fulgas/claude-a2a/commit/5996a95cdb45a6d8c264f312580076e5ac674ce4))

## [0.15.0](https://github.com/fulgas/claude-a2a/compare/v0.14.0...v0.15.0) (2026-12-14)


### Features

* **server:** a caller sees a task's progress while it runs ([e99268e](https://github.com/fulgas/claude-a2a/commit/e99268e3b62be4a16057c2eea4b9140bbf67b542))
* **server:** a task's progress includes its subagents, the API's tools and this plugin's ([8629af5](https://github.com/fulgas/claude-a2a/commit/8629af580f2d2169b146a80d79f5a629b8dcda41))
* **server:** a task's steps go as plain JSON data, known by their kind ([067a576](https://github.com/fulgas/claude-a2a/commit/067a5767621d33e71659b4664e76455390f96fb3))


### Bug Fixes

* **client:** a token or API key given to a tool stays off the command line ([#80](https://github.com/fulgas/claude-a2a/issues/80)) ([ad70e60](https://github.com/fulgas/claude-a2a/commit/ad70e6017c013537ef95dc3e7864099ae052a601))

## [0.14.0](https://github.com/fulgas/claude-a2a/compare/v0.13.1...v0.14.0) (2026-12-07)


### Features

* **server:** a cancel stops links in transit, and listed hosts match by name and port ([315e877](https://github.com/fulgas/claude-a2a/commit/315e877fb319cc81805de63595b51fc636aff9a2))
* **server:** files travel as links to hosts the server lists ([de841b3](https://github.com/fulgas/claude-a2a/commit/de841b3ea4fd70dfe351c68f8aa6a6702c768c8f))

## [0.13.1](https://github.com/fulgas/claude-a2a/compare/v0.13.0...v0.13.1) (2026-12-01)


### Bug Fixes

* **server:** a task an API error ended names the kind of error ([813f8bb](https://github.com/fulgas/claude-a2a/commit/813f8bbd580af64a14b84b544c72aae5e52c03b7))

## [0.13.0](https://github.com/fulgas/claude-a2a/compare/v0.12.2...v0.13.0) (2026-12-01)


### Features

* **server:** a message's earlier tasks reach its prompt ([eb40fe1](https://github.com/fulgas/claude-a2a/commit/eb40fe1946323e29bf272c03ec6c9d34970b505c))

## [0.12.2](https://github.com/fulgas/claude-a2a/compare/v0.12.1...v0.12.2) (2026-11-24)


### Bug Fixes

* **server:** a gRPC caller refused as not ready always gets the reason ([c4b1b65](https://github.com/fulgas/claude-a2a/commit/c4b1b6518575a62239306ec04c2001c03dbfe5b3))

## [0.12.1](https://github.com/fulgas/claude-a2a/compare/v0.12.0...v0.12.1) (2026-11-24)


### Bug Fixes

* **server:** over gRPC, a caller is authenticated before it learns the agent is not ready ([4864001](https://github.com/fulgas/claude-a2a/commit/486400100e30769d810ea0e8e5ea9ab6489caa07))

## [0.12.0](https://github.com/fulgas/claude-a2a/compare/v0.11.0...v0.12.0) (2026-11-23)


### ⚠ BREAKING CHANGES

* **server:** GET /readyz, GET /livez and the health probes extension on the card are removed; fetch the agent card for liveness

### Features

* **server:** GET /readyz, GET /livez and the health probes extension on the card are removed; fetch the agent card for liveness ([0b18fcc](https://github.com/fulgas/claude-a2a/commit/0b18fcceb388aac6c6454b8ecd9d514ea9e7c70d))
* **server:** GET /readyz, GET /livez and the health probes extension on the card are removed; fetch the agent card for liveness ([3313cf5](https://github.com/fulgas/claude-a2a/commit/3313cf59b4848098f1005591a1eae5a43ff9554a))
* **server:** GET /readyz, GET /livez and the health probes extension on the card are removed; fetch the agent card for liveness ([1f79d87](https://github.com/fulgas/claude-a2a/commit/1f79d878b96ed5eb50d06cc3a6ed46860d0d105e))

## [0.11.0](https://github.com/fulgas/claude-a2a/compare/v0.10.3...v0.11.0) (2026-11-23)


### Features

* **server:** health probes, declared on the card, and no new task while Claude cannot answer ([0e69ec5](https://github.com/fulgas/claude-a2a/commit/0e69ec5eb935820099c7d3d174a388d2543bd2b8))


### Bug Fixes

* **client:** under managed settings that configure the plugin, the client takes their options alone ([4c55686](https://github.com/fulgas/claude-a2a/commit/4c5568653c80408f4f4e6939581908d6cc901cd9))

## [0.10.3](https://github.com/fulgas/claude-a2a/compare/v0.10.2...v0.10.3) (2026-11-23)


### Bug Fixes

* **deps:** update bridge dependencies ([2fefa38](https://github.com/fulgas/claude-a2a/commit/2fefa38ef39cb28f4a5124dff7a5505715759046))
* **deps:** update bridge dependencies ([581bf79](https://github.com/fulgas/claude-a2a/commit/581bf799914c0f1d1b8d2e2b7451836f486da879))

## [0.10.2](https://github.com/fulgas/claude-a2a/compare/v0.10.1...v0.10.2) (2026-11-18)


### Bug Fixes

* **server:** under managed settings that configure the plugin, the server takes their options alone ([b74546d](https://github.com/fulgas/claude-a2a/commit/b74546da5bf9299231c3b3e64f1b3b3a5a1e59ca))

## [0.10.1](https://github.com/fulgas/claude-a2a/compare/v0.10.0...v0.10.1) (2026-11-18)


### Bug Fixes

* **release:** a release pull request cannot pass CI without its own bundle ([82b148c](https://github.com/fulgas/claude-a2a/commit/82b148c647c26598bc4aa22ea08377f77097dc9d))

## [0.10.0](https://github.com/fulgas/claude-a2a/compare/v0.9.2...v0.10.0) (2026-11-18)


### ⚠ BREAKING CHANGES

* **server:** files are refused unless inputModes names their type. To take them again, set inputModes, such as text/plain,application/json,image/* or text/plain,application/json,*/* for any file.

### Features

* **server:** the input modes are an option, text and JSON by default ([00cab7d](https://github.com/fulgas/claude-a2a/commit/00cab7d38235ff92638fe9e92668cefe394e34d3))


### Bug Fixes

* **server:** every body the server cannot read gets a JSON error, never a stack trace ([bdb38d7](https://github.com/fulgas/claude-a2a/commit/bdb38d7ac253c724a9c8f12f8c15dc55f28e792d))

## [0.9.2](https://github.com/fulgas/claude-a2a/compare/v0.9.1...v0.9.2) (2026-11-17)


### Bug Fixes

* **server:** refusals over HTTP are JSON errors in the binding's form ([d8277ac](https://github.com/fulgas/claude-a2a/commit/d8277ac40880fd8bd1936c9bcacb3d24959fec51))
* **server:** the card's input modes name every part the server takes ([f02b6a3](https://github.com/fulgas/claude-a2a/commit/f02b6a395d072b23c5b7492f271fd937847b0110))

## [0.9.1](https://github.com/fulgas/claude-a2a/compare/v0.9.0...v0.9.1) (2026-11-14)


### Bug Fixes

* **server:** a task whose subagent cannot start fails alone ([c34b35b](https://github.com/fulgas/claude-a2a/commit/c34b35bc7267312e5526c31949a8716820e25616))
* **server:** an inline task the conversation cannot take fails alone ([bd36de9](https://github.com/fulgas/claude-a2a/commit/bd36de9f8ff92ee3c518faae9d60740db55af6c4))
* **server:** sign the agent card exactly as served, security schemes included ([a3eba80](https://github.com/fulgas/claude-a2a/commit/a3eba8059c99957b6fc2abe10119ff81e7974107))

## [0.9.0](https://github.com/fulgas/claude-a2a/compare/v0.8.0...v0.9.0) (2026-11-12)


### Features

* **server:** declare more extensions in the agent card, from a file ([49c87fc](https://github.com/fulgas/claude-a2a/commit/49c87fc9df60ea683024a504b7448f22db4b6aa4))
* **server:** keep large request parts out of the prompt, in the task's inbox ([e8c337f](https://github.com/fulgas/claude-a2a/commit/e8c337f6288d40599dc3058765f653f734045192))
* **server:** take requests up to maxRequestMiB, 16 by default ([94064fb](https://github.com/fulgas/claude-a2a/commit/94064fb4f59229d338056ef7b4ec65f8dfa67277))

## [0.8.0](https://github.com/fulgas/claude-a2a/compare/v0.7.0...v0.8.0) (2026-11-12)


### Features

* **server:** answer a task with files, from its outbox ([c1fb01c](https://github.com/fulgas/claude-a2a/commit/c1fb01c5f4166eb006f484e2db0a522f4d7d64d6))
* **server:** settings for the outbox limits ([6c24abb](https://github.com/fulgas/claude-a2a/commit/6c24abb74c31614f9c3364710f07c4d257d96b1b))

## [0.7.0](https://github.com/fulgas/claude-a2a/compare/v0.6.0...v0.7.0) (2026-11-04)


### Features

* **server:** show the caller a gateway relays for, from a Secure Passport ([15fec7e](https://github.com/fulgas/claude-a2a/commit/15fec7e2f91afede5ed15a1a5812eb53ffd34de8))


### Bug Fixes

* **server:** a failed task carries no answer ([45ffac4](https://github.com/fulgas/claude-a2a/commit/45ffac4433e56e08769fbf9336c9ac5f4494828e))

## [0.6.0](https://github.com/fulgas/claude-a2a/compare/v0.5.0...v0.6.0) (2026-11-02)


### Features

* **server:** name a machine caller by its client, and a delegated one by both ([39b3fd2](https://github.com/fulgas/claude-a2a/commit/39b3fd25c55658853103d705783799c99043dee6))

## [0.5.0](https://github.com/fulgas/claude-a2a/compare/v0.4.1...v0.5.0) (2026-11-02)


### Features

* **server:** a public host for the agent card ([f8983db](https://github.com/fulgas/claude-a2a/commit/f8983db26d2a973fdebf24a82d56bbd85601b0ee))

## [0.4.1](https://github.com/fulgas/claude-a2a/compare/v0.4.0...v0.4.1) (2026-11-02)


### Bug Fixes

* **plugin:** install over HTTPS, not SSH ([927c192](https://github.com/fulgas/claude-a2a/commit/927c192efd6d537fc062cbaf19c16ba736de49e2))

## [0.4.0](https://github.com/fulgas/claude-a2a/compare/v0.3.1...v0.4.0) (2026-11-02)


### Features

* **plugin:** install the latest release instead of main ([010bef6](https://github.com/fulgas/claude-a2a/commit/010bef69c31e80b2986149a9d78fad30683116b4))

## [0.3.1](https://github.com/fulgas/claude-a2a/compare/v0.3.0...v0.3.1) (2026-11-02)


### Bug Fixes

* **bridge:** name gRPC over TLS as https:// on the agent card ([5083ac9](https://github.com/fulgas/claude-a2a/commit/5083ac9428bcda3bd804a69282b63a9ab91174d6))
* **bridge:** name gRPC over TLS as https:// on the agent card ([426f13a](https://github.com/fulgas/claude-a2a/commit/426f13a00298ae7eb8ee21b234721a15fafbd5b6))
* **deps:** rebuild the bridge with the updated lock file ([2ad900d](https://github.com/fulgas/claude-a2a/commit/2ad900db81551c4a518c13b72734ac8f7e0dc742))

## [0.3.0](https://github.com/fulgas/claude-a2a/compare/v0.2.0...v0.3.0) (2026-10-28)


### ⚠ BREAKING CHANGES

* **server:** incoming tasks now run in the conversation by default, where a caller can ask for what it holds. Set taskMode to subagent to keep the earlier behaviour, a fresh subagent per task.

### Features

* **plugin:** an icon for the plugin listing ([63983b0](https://github.com/fulgas/claude-a2a/commit/63983b0945484704a34e4f117a738695eb655be0))
* **server:** run tasks in the conversation, a fresh subagent or a fork ([e89f09d](https://github.com/fulgas/claude-a2a/commit/e89f09da5e8613e9cad4fa33897b078a8d2a7491))

## [0.2.0](https://github.com/fulgas/claude-a2a/compare/v0.1.0...v0.2.0) (2026-10-28)


### ⚠ BREAKING CHANGES

* a client call no longer sends $A2A_TOKEN, the token tool parameter or the API key to an agent whose card does not ask for them. An agent that needs a credential must say so in its card's securitySchemes.

### Features

* every security scheme of the A2A specification, on both sides ([6717c2f](https://github.com/fulgas/claude-a2a/commit/6717c2f12344b24ca7bbd5c4a28549948aeeeac0))

## 0.1.0 (2026-10-28)


### Features

* **bridge:** A2A client and server over JSON-RPC with SSE, HTTP+JSON and gRPC ([4610c99](https://github.com/fulgas/claude-a2a/commit/4610c9967a45ae9d5fdfc0383a504ac82f6e750b))
* **bridge:** API key and OIDC JWT authentication, on both sides ([3fbaa0e](https://github.com/fulgas/claude-a2a/commit/3fbaa0e6f7791d623ffba02d5f95fdfb4ff018bb))
* **plugin:** A2A tools, /a2a-serve and saved server settings for Claude Code ([40bc332](https://github.com/fulgas/claude-a2a/commit/40bc3321099fe9464051bc4b16ae4ab0642af7e0))
* **plugin:** options for server and client credentials ([ba80169](https://github.com/fulgas/claude-a2a/commit/ba80169b8b0398a549465d81dd9d166dcbe1d0d3))
* **plugin:** options for the server's limits ([55728e3](https://github.com/fulgas/claude-a2a/commit/55728e350eac06ae28261e3217d0e0535646fde9))
* **server:** limit failed sign-ins and tasks ([45aace5](https://github.com/fulgas/claude-a2a/commit/45aace574f2033bc6eadabfd79f91a0397a87914))
