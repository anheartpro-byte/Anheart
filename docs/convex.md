# Convex : base de données et fonctions distantes

Convex (`convex/`) est la couche distante d'Anheart. Il stocke les comptes, les
machines, les séances et la télémétrie. Il sert deux clients :

- le **site Next.js** (voir [tableau-de-bord.md](tableau-de-bord.md)), par des
  *queries* et *mutations* publiques, authentifiées par Clerk ;
- le **Raspberry Pi** (voir [raspberry-pi.md](raspberry-pi.md)), par des
  **routes HTTP** authentifiées par la clé API de la machine.

> **État réel.** Le code Convex compile (`npx tsc --noEmit -p convex` : 0 erreur)
> et ses tests s'exécutent en mémoire (`npm run test:convex`). Le code décrit ici
> (nouveau schéma, `convex/training.ts`, routes machine) tourne depuis le
> 1er octobre 2026 sur le déploiement de **développement** (`standing-jay-887`),
> où il a été testé de bout en bout avec une console de Pi en simulation : voir
> [deploiement.md](deploiement.md#4-essai-de-bout-en-bout-du-1er-octobre-2026).
> La **production** (`clean-giraffe-153`) le sert depuis le 29 octobre 2026
> (ANH-82, code de `develop` `f0bccf7`), retrait de l'ancien mode
> d'enregistrement ECG compris (routes, mutations, migration). Ce qui est
> fusionné dans `develop` après ce commit n'y arrive qu'au déploiement suivant
> ([passation](handoff.md), section 6), dont le retrait du schéma de
> `machines.config` (ANH-211) et des anciens champs de clé (ANH-238).

Sommaire :

1. [Principe : le Pi décide, Convex reflète](#1-principe--le-pi-décide-convex-reflète)
2. [Le schéma](#2-le-schéma)
3. [Règles d'autorisation](#3-règles-dautorisation)
4. [Fonctions de `training.ts`](#4-fonctions-de-trainingts)
5. [Autres fonctions publiques](#5-autres-fonctions-publiques)
6. [Routes HTTP machine (`convex/http.ts`)](#6-routes-http-machine-convexhttpts)
7. [Tâche planifiée](#7-tâche-planifiée)
8. [Déployer](#8-déployer)
9. [Défauts connus et reste à faire](#9-défauts-connus-et-reste-à-faire)
10. [Tests automatisés](#10-tests-automatisés)
11. [Versions et compatibilité](#11-versions-et-compatibilité)

---

## 1. Principe : le Pi décide, Convex reflète

- Le Pi est **l'autorité** sur la machine et la sécurité. Convex ne commande
  jamais le moteur.
- Convex vérifie les droits et la physiologie **avant** d'accepter un lancement,
  pour qu'un utilisateur du site ait un refus immédiat. Le Pi **revérifie tout**
  et peut encore refuser (câblage d'arrêt d'urgence non attesté, verdict de
  sécurité en cours, défaut variateur, programmes désactivés…). Un refus revient
  comme une séance `failed` avec la raison du Pi.
- Seul le Pi termine une séance qu'il a démarrée. Une séance dont Convex n'a
  plus de nouvelles depuis 10 min est marquée `interrupted` (« interrompue,
  fin inconnue »), jamais `completed` ni `failed` : le Pi n'en est pas averti,
  et elle redevient `active` ou se termine dès qu'il se manifeste
  ([Tâche planifiée](#7-tâche-planifiée)).
- Deux types de séance d'entraînement :
  - **auto** : un programme enregistré sur le Pi ; la fréquence cardiaque pilote
    la vitesse. C'est **le seul** type qu'on peut lancer depuis le site.
  - **manual** : l'opérateur fixe la vitesse. **Aucune mutation Convex ne crée
    une séance manuelle.** Le Pi l'enregistre après l'avoir démarrée lui-même
    (`/api/machine/training/local`), pour que le site l'affiche.
- L'ancien mode « enregistrement ECG seul » est **retiré** : plus aucune
  fonction ni route ne crée, ne démarre, n'alimente ni ne termine une séance
  d'enregistrement. Ses séances restent en base, sans champ `kind`, en lecture
  seule ; les lectures les rapportent avec le type `recording`.

Voir le [glossaire](glossaire.md) pour « zone », « palier hard max / critique ».

---

## 2. Le schéma

Fichier : `convex/schema.ts`.

### `organizations` : les clients

Une organisation est un client (un centre). C'est le **miroir** d'une
organisation Clerk : Clerk porte l'appartenance, les rôles et les invitations ;
Convex reste l'autorité sur les données.

| Champ | Type | Rôle |
|---|---|---|
| `clerkOrgId` | string, optionnel | Identifiant de l'organisation dans Clerk (revendication `org_id` du jeton). Absent seulement sur l'organisation par défaut créée par la migration, tant qu'elle n'est pas reliée à Clerk. |
| `name`, `slug` | string | Nom et identifiant court. |
| `createdAt` | number | ms Unix. |
| `settings` | objet | `requirePrescription` (booléen, `false` par défaut) et `language` (`"fr"` \| `"en"`). |

Index : `by_clerk_org_id`, `by_slug`.

### `memberships` : qui appartient à quelle organisation

Miroir des appartenances Clerk. Un compte peut appartenir à plusieurs
organisations.

| Champ | Rôle |
|---|---|
| `userId`, `organizationId` | Le compte et l'organisation. |
| `role` | `"admin"` \| `"gestionnaire"` \| `"user"` : le rôle tenu **dans cette organisation** (miroir de `org:admin`, `org:gestionnaire`, `org:patient`). |
| `active` | `false` garde la trace d'un retrait. Une appartenance inactive ne compte plus pour les autres (le compte n'est plus un membre qu'on peut lister, lier ou désigner) ni pour le compte lui-même pendant la transition sans jeton d'organisation. Elle **ne coupe pas** un appelant dont le jeton nomme encore l'organisation : le jeton fait foi, et le retrait prend effet quand Clerk cesse de délivrer la revendication, c'est-à-dire à l'expiration du jeton en cours. |

Index : `by_user`, `by_organization`, `by_user_and_organization`,
`by_active_and_organization` (les membres actifs d'une organisation, ou de
toutes : ce que compte `dashboard.counters`).

### `organizationId` : à quelle organisation appartient une ligne

Vingt tables portent un champ `organizationId` dans `convex/schema.ts` :

- Douze ont un index `by_organization` : `memberships`, `users` (organisation
  principale du compte), `user_gestionnaires`, `machine_gestionnaires`,
  `machine_user_permissions`, `machine_profiles`, `machines`, `machine_registry`,
  `sessions`, `session_summaries_v2`, `training_telemetry` et `training_events`.
  `memberships` a aussi `by_user_and_organization` et
  `by_active_and_organization`. `sessions` a aussi
  `by_status_and_organization`, `by_organization_and_started`,
  `by_organization_and_status_and_started`,
  `by_organization_and_machine_and_started`,
  `by_organization_and_machine_and_status_and_started`,
  `by_organization_and_user_and_started` et
  `by_organization_and_user_and_status_and_started`.
- Cinq ont d'autres index par organisation : `patient_invitations`
  (`by_organization_and_email`), `fitness_assessments` et `consents`
  (`by_user_and_organization`, puis respectivement `submittedAt` et `signedAt`
  dans ce même index), `audit_log` (`by_organization_and_at`,
  `by_organization_and_actor_role_and_at`,
  `by_organization_and_target_type_and_at`,
  `by_organization_and_actor_and_at`, `by_organization_and_action_and_at`,
  `by_organization_and_target_and_at`) et `notifications`
  (`by_user_and_organization_and_updated`, `by_user_and_organization_and_read`,
  `by_user_and_organization_and_machine_and_updated`,
  `by_user_and_organization_and_machine_and_read_and_session`).
- Trois n'ont pas d'index par organisation : `machine_health_history`
  (lecture par machine et période), `session_record_files` et
  `session_record_uploads` (lecture par séance, machine ou jeton de dépôt).
  Leurs droits se vérifient par la machine ou la séance, dont elles copient
  l'organisation.

Toute nouvelle table de données d'une organisation porte `organizationId`.
`training_events` et `session_summaries_v2` le copient de leur séance ; ce ne
sont pas des tables communes à tous les clients. Les tables globales et les
tables liées ci-dessous expliquent les absences actuelles du champ.

Treize tables ne le portent pas : `organizations` décrit les organisations
elles-mêmes ; `clerk_webhook_events` déduplique les événements Clerk au niveau
global ; `software_releases`, `software_release_levels` et
`medical_parameters_versions` sont des registres communs à tous les clients ;
`record_upload_sweeps` conserve le curseur global de nettoyage des dépôts ;
`job_runs` le marqueur de la passe en cours d'une tâche paginée (ANH-231) ;
`ecg_data`, `session_summaries` et `session_record_manifest_pages` se lisent par
leur séance ; `machine_api_keys` et `machine_heartbeats` par leur machine ;
`notification_settings` par leur compte. Ces six dernières tables liées
suivent les droits de leur séance, machine ou compte, sans index par
organisation propre.

La migration ANH-114 plus loin rattache neuf tables : machines, comptes,
liens passager-gestionnaire et les six tables rattachées aux machines, dont
`training_events`, ajoutée après son périmètre initial de huit.

- Une **machine appartient à exactement une organisation**. Ce qu'elle écrit
  par les routes machine (séances locales, télémétrie, programmes) et ce qui
  s'y rattache (liens, droits de lancement, séances lancées du site) **hérite de
  l'organisation de la machine**, calculée sur le serveur.
- Le champ est **optionnel dans le schéma** pour que les lignes écrites avant
  la migration se chargent encore. Une ligne sans organisation n'est servie à
  personne, sauf à l'admin Anheart ([§3](#3-règles-dautorisation)).
- La migration `migrations/multiOrganization:attachExistingRowsToAnheart`
  crée l'organisation « Anheart » et y rattache toutes les lignes existantes
  ([§8](#activer-le-multi-organisation)).

### `audit_log` : journal d'audit (ANH-167)

Une ligne attribue une action sensible à son acteur, à sa cible et à sa
requête. Les valeurs fermées sont définies dans
[`convex/lib/audit.ts`](../convex/lib/audit.ts) et reprises par le schéma.

| Champ | Type et sens |
|---|---|
| `at` | Nombre, date serveur à l'insertion, en ms Unix. |
| `organizationId` | Identifiant d'organisation, facultatif pour une action globale. Une ligne sans organisation n'est lisible que par l'admin Anheart. |
| `actorId` | Identifiant de `users` ou de `machines`, absent pour le système. |
| `actorRole` | `admin`, `org_admin`, `gestionnaire`, `user`, `machine` ou `system`. Le rôle de l'acteur au moment de l'effet. |
| `action` | Une des 68 valeurs de `AUDIT_ACTIONS`, énumération fermée ; catégories décrites au [§5](#convexlibauditts-anh-167). |
| `targetType` | `user`, `machine`, `machine_key`, `machine_pairing`, `machine_operator`, `machine_device`, `session`, `fitness_assessment`, `consent`, `organization`, `software_release`, `medical_parameters_version`, `programme`, `patient_invitation`, `incident` ou `machine_config`. Déduit de l'action par `AUDIT_ACTION_TARGET`. `user.invited` cible une `patient_invitation`, y compris quand aucun profil unique ne peut être lié à l'invitation. |
| `targetId` | Chaîne, identifiant de la cible ; il reste dans le journal après la suppression de celle-ci. |
| `details` | Objet facultatif, dont seules les clés ci-dessous sont admises. |
| `requestId` | Identifiant de requête Convex lu par `ctx.meta.getRequestMetadata()`, partagé par la route ou l'action d'origine et la mutation qu'elle appelle, ainsi que par les lignes d'une même requête. |
| `source` | `site`, `machine`, `cron`, `webhook` ou `operator`. |

La source **`operator` est une extension d'EX-1 décidée pendant le
développement faute de valeur adaptée, à relire par le chef de projet**.
Elle désigne les fonctions lancées en ligne de commande avec la clé de
déploiement : `machineKeys.createKeyByOperator`,
`machineKeys.revokeKeyByOperator`, `medicalParameters.registerVersion`
(écriture par `medicalParametersStore.insertVersion`), et les deux migrations
`migrations/multiOrganization.attachExistingRowsToAnheart` et
`migrations/multiOrganization.repairDuplicatedAnheartOrganization` pour le
retrait d'un opérateur de console qu'elles causeraient
(`machine_operator.released`, ANH-152). Ces fonctions sont
internes ; l'acteur est `system`, sans `actorId`. Le site et les routes
machine ne peuvent pas emprunter ce chemin.
La source est attribuée par le chemin de code, pas constatée à l'exécution :
une fonction interne lancée avec la clé de déploiement garde la source de
son chemin, par exemple `machine` pour `training.markTrainingStarted`.

Les clés autorisées de `details` sont `fields`, `role`, `previousRole`,
`level`, `previousLevel`, `version`, `softwareVersion`,
`medicalParametersVersion`, `machineId`, `userId`, `gestionnaireId`, `added`,
`removed`, `count`, `outcome` et `expiresAt`. Toutes sont facultatives.
Les chaînes contiennent des noms de champs, identifiants ou versions,
jamais le contenu libre saisi par un utilisateur. `role` et `previousRole`
reprennent les quatre rôles humains ci-dessus ; `level` et `previousLevel`
reprennent les niveaux fermés de `convex/lib/releaseValidation.ts` ;
`outcome` est seulement `completed` ou `failed`, résultat technique d'une
séance, jamais un verdict d'aptitude.
`fields` ne contient que les noms des champs réellement modifiés. Les listes
`added` et `removed` sont limitées chacune aux 1 000 premiers identifiants ;
si l'une dépasse ce plafond, `count` donne le total des deux listes avant
troncature. Une invitation conserve ses gestionnaires dans `added` et
chaque lien créé à son acceptation a sa propre ligne. Un changement de
propriétaire machine donne le nouveau propriétaire dans `gestionnaireId` ;
une correction du niveau d'une release conserve `previousLevel`.

Les versions de fiche variateur et la version fournie directement à
`medicalParametersStore.insertVersion` ne sont pas copiées dans les détails :
ces mutations ne leur imposent pas de format strict. Les versions de release
restantes passent `isReleaseVersion` ; `softwareVersion` d'une revue machine
passe aussi ce format et doit exister dans le registre des releases Pi.
`medicalParametersVersion` d'une revue n'est pas copiée non plus : son
existence en base ne garantit pas un format, puisque l'insertion interne
accepte un texte libre. Cette vérification métier reste inchangée. La machine
de la fiche et l'identifiant de la version créée restent les cibles de leurs lignes.
La clé `medicalParametersVersion` n'est remplie que par `programme.validated`
(ANH-137) : la version écrite par le serveur pour laquelle le programme a été
validé.

Conformément au principe 6 du processus de développement, aucune donnée de
santé ni texte libre ne doit y entrer : ni FC max, année de naissance,
réponses ou verdict d'aptitude, notes, code ou motif de fin de séance,
mesures ECG ou BPM, noms, motifs ou adresses. Les validateurs ferment les
clés ; les appels et leurs tests vérifient les valeurs réellement écrites.
Le classement des données de santé reste à décider dans ANH-172 ; tout ajout
de clé exige une relecture.

Les douze index ordonnent les lectures par `at` : `by_at`,
`by_organization_and_at`, `by_actor_and_at`, `by_action_and_at`,
`by_actor_role_and_at` (`actorRole`, `at`),
`by_organization_and_actor_role_and_at` (`organizationId`, `actorRole`, `at`),
`by_target_and_at` (`targetType`, `targetId`, `at`),
`by_target_type_and_at`, `by_organization_and_target_type_and_at`,
`by_organization_and_actor_and_at`, `by_organization_and_action_and_at` et
`by_organization_and_target_and_at`. Les variantes d'organisation ajoutent
`organizationId` en tête des champs.

La table est **append-only** : seule `audit()` y insère une ligne, dans la
même transaction que l'effet ; aucune fonction ne la modifie ni ne la
supprime. [`convex/auditLog.test.ts`](../convex/auditLog.test.ts) énumère les
fonctions enregistrées dans tout `convex/**/*.ts`, hors fichiers générés,
tests, fixtures, setup et matrices. Le test cherche le littéral `audit_log` :
un module qui le nomme, hors `lib/audit.ts` et le schéma, n'enregistre que
des requêtes et n'appelle ni `patch`, ni `replace`, ni `delete` ; aucune
écriture ne nomme la table, nulle part ; `lib/audit.ts` n'y fait qu'insérer.
Ce sont les protections fortes. S'y ajoute une garde de motif sur les
écritures `delete`, `patch` et `replace` de la base : elle refuse toute
assertion de type (`as ...` ou `<Type>...`, y compris `GenericId<...>`) dans
leur identifiant, et toute écriture sur un alias de la base déclaré par
`const w = ctx.db`, `ctx["db"]` ou une déstructuration (`const { db } = ctx`,
renommée ou dans un paramètre), vu dans la seule portée qui le déclare ; elle
lit `ctx.db["patch"]` et refuse un appel par une clé calculée
(`ctx.db[name]`). C'est une vérification de motifs, pas une preuve
générale : elle ne suit pas le flux des valeurs. Lui échappent notamment un
identifiant non typé, une assertion faite avant l'appel, `ctx.db` passé en
paramètre à une fonction, `ctx.db` entre parenthèses, converti (`as`) ou
assuré non nul (`!`), un appel par `Reflect.apply` ou `.call`, une méthode
extraite (`const { patch } = ctx.db`), un alias obtenu par affectation
(`let w; w = ctx.db`) ou par un autre alias, l'opérateur virgule, et un nom
de table construit.
**Aucune purge n'existe.** La rétention envisagée est de **5 ans, à
confirmer par ANH-87a** ; rien n'est supprimé, ni avant ni après cinq ans,
tant que cette durée et sa mise en œuvre ne sont pas décidées. La portée de
l'immutabilité est précisée dans
[securite.md §14](securite.md#14-journal-daudit-anh-167).

### `users` : comptes

| Champ | Type | Rôle |
|---|---|---|
| `clerkId` | string | Identifiant Clerk (`identity.subject`). Chaîne vide pour un patient créé par un gestionnaire et pas encore lié. |
| `role` | `"admin"` \| `"gestionnaire"` \| `"user"` | **Miroir en lecture seule** du rôle du compte. `user` = patient / pratiquant. Il sert à l'affichage ; il n'est **jamais lu pour autoriser** l'appelant ([§3](#3-règles-dautorisation)). |
| `organizationId` | id organizations, optionnel | Organisation principale du compte. |
| `gestionnaireId` | id users, optionnel | **Ancien champ**, gardé pour compatibilité ; remplacé par la table `user_gestionnaires`. |
| `firstName`, `lastName`, `email` | string | Identité. |
| `language` | `"fr"` \| `"en"` | Langue. |
| `hrMax` | number, optionnel | FC max **mesurée** (bpm), un entier. Prioritaire sur l'estimation. |
| `birthYear` | number, optionnel | Année de naissance, un entier. Sert à l'estimation Tanaka et au contrôle d'âge. |
| `createdAt` | number | ms Unix. |

Index : `by_clerk_id`, `by_gestionnaire`, `by_role`, `by_organization`.

### `user_gestionnaires` : quel gestionnaire suit quel patient

Relation plusieurs-à-plusieurs : `userId` (patient), `gestionnaireId`,
`createdAt`, `createdBy`. Index `by_user`, `by_gestionnaire`,
`by_user_and_gestionnaire`. Le lien vit dans **une** organisation
(`organizationId`) : le même patient et le même gestionnaire peuvent être liés
dans deux organisations, par deux lignes distinctes, et un lien ne vaut que
dans la sienne.

### `fitness_assessments` : aptitude du passager (ANH-143)

Chaque soumission ajoute une ligne ; elle ne remplace pas l'historique. L'index
`by_user_and_organization` porte aussi `submittedAt` : la saisie la plus
récente est la seule qui décide de l'aptitude au lancement. Une nouvelle
saisie repasse donc le passager à `rider_not_fit` jusqu'à sa validation.

| Champ | Sens |
|---|---|
| `userId`, `organizationId` | Passager et organisation de la saisie. |
| `questionnaireVersion`, `answers` | Version du questionnaire et réponses booléennes indexées par les identifiants de questions. |
| `outcome` | Résultat calculé : `fit`, `unfit` ou `needs_medical_opinion`. La validation ne le modifie jamais. |
| `submittedBy`, `submittedAt` | Compte qui a envoyé la saisie, et date serveur en ms Unix. |
| `validatedBy`, `validatedAt` | Gestionnaire ou administrateur qui a relu la saisie, et date serveur ; absents avant la validation. |
| `validUntil` | Fin de validité en ms Unix ; requise pour valider un résultat `fit`, absente pour les autres résultats. |
| `notes` | Note facultative de validation, limitée à 1000 caractères après suppression des espaces de bord. |

Les réponses et les notes sont des données de santé. `fitness.ts` ne les
renvoie qu'aux gestionnaires du passager et aux administrateurs, jamais au
passager lui-même, à un tiers ou à un autre centre. Elles ne sont écrites dans
aucun journal, événement ou enregistrement de séance.

### `consents` : consentement du passager (ANH-143)

Chaque ligne garde une signature et son retrait éventuel. L'index
`by_user_and_organization` inclut `signedAt` pour lire les consentements d'un
passager dans un centre. Le lancement n'accepte que le consentement non retiré
dont `textVersion` est la version courante.

| Champ | Sens |
|---|---|
| `userId`, `organizationId` | Passager et organisation de la signature. |
| `textVersion` | Version du texte accepté. |
| `signedAt`, `signedVia` | Date serveur en ms Unix et origine (`site` ou `console`). |
| `withdrawnAt`, `withdrawnBy` | Date du retrait et compte qui l'a effectué ; absents tant que le consentement reste actif. |

### `machine_gestionnaires` : quel gestionnaire gère quelle machine

`machineId`, `gestionnaireId`, `isOwner` (le premier gestionnaire assigné à la
création), `createdAt`, `createdBy`. Index `by_machine`, `by_gestionnaire`,
`by_machine_and_gestionnaire`.

### `machine_user_permissions` : droits de lancement

Quel patient (`userId`) peut lancer **lui-même** une séance auto sur quelle
machine (`machineId`). `grantedBy`, `createdAt`. Index `by_machine`, `by_user`,
`by_machine_and_user`. Voir [§3](#3-règles-dautorisation).

### `software_releases` : versions publiées

Une ligne par version publiée d'un composant. Écrite seulement par l'admin
Anheart (`softwareReleases.recordRelease`), à la fin d'une release
([release.md](release.md#6-enregistrer-la-version-dans-convex)). Le registre
vaut pour **tous les clients** : la table n'a pas d'`organizationId`, et
l'admin d'une organisation cliente ne la lit ni ne l'écrit.

| Champ | Sens |
|---|---|
| `component` | `pi` (Raspberry Pi), `cloud` (Convex) ou `web` (site) |
| `version` | le tag de la version, par exemple `pi-0.1.0` : la même chaîne que le Pi annoncera dans son heartbeat (ANH-133) |
| `validationLevel` | pour une version du Pi seulement : `bench`, `auto_validated` (M5) ou `occupied_validated` (M6) |
| `releasedAt` | date de la release, ms Unix |
| `notes` | texte libre ; obligatoire quand le niveau d'une version déjà enregistrée change |
| `recordedBy`, `updatedAt` | l'admin qui a écrit la ligne en dernier, et quand |

Index `by_component_and_version`.

La ligne dit le niveau **en vigueur**. Ce qu'un changement de niveau remplace
n'est pas perdu : la table `software_release_levels` garde chaque niveau qu'une
version du Pi a porté, une ligne par décision, du plus ancien au plus récent.
Elle ne fait que s'allonger, et n'a pas d'`organizationId` non plus.

| Champ | Sens |
|---|---|
| `releaseId` | la ligne de `software_releases` |
| `validationLevel` | le niveau décidé |
| `reason` | les `notes` données avec la décision (le motif ; facultatif pour le premier niveau) |
| `decidedBy`, `decidedAt` | l'admin qui l'a décidé, et quand |

Index `by_release`. Une ligne de `software_releases` écrite avant cette table
n'y a aucune décision : elle est lue comme sa propre première décision (son
niveau, ses `notes`, son `recordedBy`, son `updatedAt`), et cette première
décision est écrite dans la table à la première écriture qui suit, changement
de niveau ou simple correction, avant que la ligne soit réécrite. Les deux
tables sont un ajout au schéma : aucune donnée existante n'est à migrer.

**Règle portée par `validationLevel`.** Une machine validée pour les séances
programmées (M5) ne reçoit qu'une version `auto_validated` ou
`occupied_validated` ; une machine validée pour une personne à bord (M6) ne
reçoit qu'une version `occupied_validated`. Un état de machine que la règle ne
connaît pas ne reçoit aucune version. La règle est codée dans
`convex/lib/releaseValidation.ts` (`releaseAllowedOnMachine`) : le registre
machine (ANH-147) l'appelle pour comparer les versions annoncée et attendue
au niveau de la machine. Le refus d'installation par la mise à jour à
distance reste bloqué par ANH-116. Détail dans
[release.md](release.md#2-le-niveau-de-validation-dune-version-du-pi).

Ces deux tables ne sont déployées sur aucun déploiement.

### `medical_parameters_versions` : registre global des paramètres médicaux

Une ligne par version signée du fichier médical. Ce registre est commun à tous
les clients : il n'a pas d'`organizationId`.

| Champ | Sens |
|---|---|
| `version` | Version `MAJEUR.MINEUR.CORRECTIF`. |
| `issuedAt`, `signedBy` | Date de décision et identifiant du signataire repris du fichier. |
| `storageId` | Référence au fichier JSON exact dans le stockage Convex. |
| `signature` | Signature Ed25519 détachée, encodée en base64. |
| `zoneCeilingFraction`, `minRiderAge`, `hrMaxFormula` | Valeurs validées que Convex utilise pour la fraction de zone, l'âge minimum et l'estimation Tanaka. |
| `registeredAt` | Date d'inscription, en ms Unix. |

Index : `by_version`. Les versions sont ajoutées, jamais remplacées ;
l'inscription refuse un doublon et toute version qui n'est pas supérieure à la
plus grande déjà inscrite. La version courante est la plus grande dans l'ordre
sémantique des trois nombres.

`medicalParameters.registerVersion` vérifie la signature sur les octets UTF-8
exacts du fichier, puis son format et ses bornes. La clé publique utilisée est
la copie de `raspberry-pi/config/medical.pub` dans
`convex/lib/medicalParameters.ts`. L'action stocke le fichier puis appelle
`medicalParametersStore.insertVersion` ; si cette insertion échoue, elle
supprime le fichier du stockage.

`insertVersion` échoue dans la même transaction les lancements auto `pending`
déjà expirés. Un lancement auto `pending` non expiré bloque l'inscription. Le
contrôle et l'insertion sont dans la même transaction : le message donne leur
nombre et invite à réessayer après leur armement, leur échec ou leur expiration ;
le délai effectif est celui de `PENDING_SESSION_TTL_S` (300 s par défaut,
jusqu'à 600 s si configuré). Cette règle empêche la fraction de zone courante
de changer entre la création et l'armement d'un lancement. La zone courante
reste appliquée aux nouveaux lancements, et n'est donc pas recalculée à
l'armement ; le pratiquant, son âge minimum et sa FC max restent revérifiés.

### `machine_profiles` : programmes synchronisés depuis le Pi

Copie en lecture seule du `ProfileStore` du Pi. **Remplacée en bloc** à chaque
synchronisation (`syncProfiles`).

| Champ | Rôle |
|---|---|
| `machineId` | Machine d'origine. |
| `profileId`, `name` | Identifiant et nom du programme. |
| `totalDurationS` | Durée totale (s). |
| `zoneLowBpm`, `zoneHighBpm` | Zone cible (bpm). |
| `hardMaxBpm`, `criticalBpm` | Paliers de sécurité cardiaque du programme. |
| `subjectHrMax` | FC max pour laquelle le programme est écrit. |
| `minRunRpm`, `maxRpm` | Vitesse minimale de marche et plafond, en **tr/min moteur**. |
| `storeRev`, `updatedAt` | Révision du magasin côté Pi ; date de réception. |

Le Pi n'envoie que les programmes dont les paliers égalent ceux de son
superviseur (`runnable_profiles` dans `raspberry-pi/src/cloud_sync.py`) : un
programme que le Pi refuserait n'est jamais proposé sur le site. Depuis le
contrat 1.11 (ANH-138), ce sont les programmes du catalogue signé que la
machine a revalidés et acceptés, ou ses programmes de secours tant qu'elle
n'a reçu aucun catalogue signé ; ce qu'elle a refusé est dans
`machines.programmeCatalog`, jamais ici.

### `programmes` et `programme_revisions` : le catalogue de programmes (ANH-137)

Les programmes de séance que l'équipe Anheart écrit depuis le site, sans
toucher au Pi. Règles, cycle de vie et rôles : [programmes.md](programmes.md).
Ceux qui sont publiés partent vers les machines, signés, par
`GET /api/machine/programmes` (ANH-138, [§6](#6-routes-http-machine-convexhttpts)) ;
chaque machine les revalide, et les lancements utilisent toujours
`machine_profiles`, c'est-à-dire ce qu'elle a accepté.

| Champ | Sens |
|---|---|
| `profileId`, `name`, `totalDurationS`, `baselineS`, `warmupMaxS`, `holdMinS`, `cooldownS`, `recoveryS`, `zoneLowBpm`, `zoneHighBpm`, `hardMaxBpm`, `criticalBpm`, `subjectHrMax`, `minRunRpm`, `maxRpm`, `warmupRpmCeilingFraction`, `channels`, `allowAboveNameplate` | Les champs d'un `TrainingProfile` du Pi (`raspberry-pi/src/training/plan.py`), en camelCase, mêmes unités (s, bpm, tr/min moteur). `channels` : noms de voies du Pi (`ECG`, `EDA`, `SpO2`, `RESP`, `EMG`, `LUX`). Un `profileId` n'appartient qu'à un programme, retiré compris. |
| `organizationId` | `null` : catalogue Anheart, seul cas écrit pour l'instant. |
| `status` | `draft`, `validated`, `published` ou `retired`. |
| `schemaVersion` | Version de la forme de la ligne, 1. |
| `revision` | 0 jusqu'à la première publication, plus 1 à chaque publication. |
| `medicalParametersVersion` | Version du fichier médical dont les bornes ont servi à la validation : celle de `raspberry-pi/config/medical_parameters.json`, écrite par le serveur à chaque enregistrement. |
| `medicalSignoff` | `{by, at, note}` (signataire médical, date de sa signature en ms Unix, note), ou `null` avant la validation. |
| `simulationReport` | `storageId` du rapport de simulation joint, ou `null`. Effacé à chaque réécriture du brouillon. |
| `validatedBy` | Admin qui a validé, ou `null`. |
| `createdBy`, `updatedBy`, `createdAt`, `updatedAt` | Auteur, dernier à avoir écrit les valeurs ou changé l'état, dates en ms Unix. Joindre un rapport ne change pas `updatedBy`. |

Index : `by_status` (le catalogue publié), `by_profile_id` (unicité).

`programme_revisions` garde la copie complète du programme à chaque
publication, avec `programmeId`, sans jamais la modifier. Une séance garde
de son côté sa propre copie figée (`profileId`, `profileName`, zone, durée,
FC max) : retirer un programme ne change aucune séance.

### `machine_registry` : identité, mesures et validation (ANH-147)

Une ligne liée à une seule machine par `machineId`, sans modifier les données
envoyées par le Pi. Les index sont `by_machine` et `by_organization`.
`organizationId` est recopié depuis la machine à chaque écriture, comme pour
`machine_profiles`. Une machine sans ligne a un registre vide et le niveau
`none` ; aucune mesure ni pièce jointe n'est inventée.

| Champs | Contenu |
|---|---|
| `serialPi`, `serialDrive`, `serialMotor`, `serialGearbox`, `bitalinoAddress` | Identité matérielle optionnelle ; adresse BITalino au format MAC, normalisée en majuscules. |
| `armRadiusM`, `legTipRadiusM`, `radiiMeasuredAt`, `radiiMeasuredBy` | Rayons mesurés en mètres, date Unix en ms et nom du mesureur. Valeurs finies strictement positives et au plus 10 m : borne de plausibilité contre une erreur d'unité, pas une limite de sûreté. |
| `commissionedAt`, `site`, `contacts` | Date de mise en service, adresse texte, au plus 20 identifiants de membres actifs de l'organisation, sans doublon. Aucun e-mail dans la lecture du registre. |
| `expectedSoftwareVersion` | Tag `pi-X.Y.Z` présent dans `software_releases`. Une version insuffisamment validée est signalée et reste sélectionnable. |
| `driveParameterSheet` | Fiche variateur avec `storageId`, `contentType` (PDF ou JSON), `version`, `signedBy`, `at`, `attachedBy`, `attachedAt`, et depuis ANH-115 `parameters` facultatif : tFr, HSP et LSP en Hz, ACC et dEC en s, tapés avec la fiche, au dixième, dans les plages du clavier du variateur (`sheet_bounds` de `machine_commissioning`), LSP ≤ HSP ≤ tFr, sinon `invalid_drive_parameters`. Le fichier lui-même n'est jamais lu. Une mise en service ne s'enregistre que contre une fiche qui porte ses valeurs ([§6](#la-mise-en-service-dune-machine-contrat-118-anh-115)). |
| `driveParameterSheetHistory` | Toutes les fiches remplacées, conservées avec leur fichier. |
| `validation` | `level` (`none`, `bench`, `auto`, `occupied`), `reviews` et `downgrades`. |
| `updatedAt`, `updatedBy` | Date et administrateur de la dernière écriture. |

Une revue contient `level`, `by`, `at`, `reportStorageId`, `softwareVersion`
et `medicalParametersVersion` (version enregistrée ou `null`). Une descente
contient `from`, `to`, `by`, `at`, `reason`. Ces historiques ne sont jamais
effacés par les mutations. Le niveau monte uniquement par une revue jointe,
exactement au niveau suivant. `occupied` exige une version médicale et reste
refusé tant que `MEDICAL_PUBLIC_KEY_PEM` est la clé publique de test ;
`cle-de-test` désigne le signataire du fichier de test, pas le nom de la clé.
ANH-98 doit remplacer cette clé. Seul l'admin Anheart descend le niveau, avec un
motif de 3 à 500 caractères après suppression des espaces extérieurs.

Les chaînes sont nettoyées et limitées à 200 caractères (adresse : 500,
version de fiche : 50). Les dates saisies sont des entiers Unix en ms entre
le 1er janvier 2024 UTC et maintenant plus 24 h. Une pièce jointe doit
exister dans Convex Storage, être un PDF ou JSON de 10 Mio au plus, avoir
été téléversée depuis moins d'une heure et ne figurer dans aucun registre,
ni comme fiche courante, ni dans un historique, ni comme compte rendu.
Aucune donnée de santé ne doit être déposée dans le registre ou la fiche.
Résiduel Storage : un fichier téléversé puis refusé au rattachement reste
dans le Storage sans référence de registre et sans URL exposée. Point de
suivi : prévoir le nettoyage des dépôts non rattachés ; aucun mécanisme de
purge supplémentaire n'est livré ici.

### `machine_configs` : la configuration des machines (ANH-141)

Une ligne par révision de la configuration d'une machine, proposée et
approuvée sur le site, puis appliquée au repos par la console, qui la
revalide. Les clés, leur famille (`exploitation` ou `safety`), leur type,
leurs bornes et leur défaut sont
[`contracts/machine-config.json`](../contracts/machine-config.json), lu par
Convex (`convex/lib/machineConfig.ts`) et épinglé côté Pi
(`raspberry-pi/src/machine_config.py`). Les valeurs d'une révision ne sont
jamais réécrites : un changement est une révision de plus.

| Champ | Contenu |
|---|---|
| `machineId`, `organizationId` | La machine et son organisation, recopiée à l'écriture. |
| `revision` | 1 pour la première de la machine, plus un à chaque proposition. |
| `values` | Toutes les clés du contrat, validées comme la console les valide. `null` : clé nullable non renseignée. |
| `canonical`, `hash` | Le texte JSON canonique des valeurs (clés triées, sans espace), envoyé tel quel à la machine, et son SHA-256 en hexadécimal minuscule. |
| `status` | `draft`, `approved` (ce que la machine reçoit), `applied` (la machine dit l'avoir appliquée) ou `rejected`. |
| `changedKeys` | Les clés qui diffèrent de la révision appliquée au moment de la proposition, toutes sans révision appliquée. |
| `proposedBy`, `proposedByRole`, `proposedAt` | L'auteur, son rôle (`admin` ou `org_admin`) et la date. |
| `approvedBy`, `approvedAt` | Qui a validé : quand une clé de sûreté change par rapport à la révision appliquée, l'auteur puis un autre admin Anheart, deux comptes distincts ; sinon l'approbateur seul, qui peut être l'auteur. |
| `appliedAt`, `appliedHash` | Quand la machine a dit l'avoir appliquée, et l'empreinte qu'elle a donnée. |
| `rejectedAt`, `rejectedBy`, `rejectReason` | Le refus : par un admin avec son motif, par une proposition ou une approbation plus récente (« remplacée par la révision N »), ou par la machine (« refusée par la machine : » suivi de sa raison, sans `rejectedBy`). |

Index : `by_machine_and_revision`, `by_organization`. La révision « en
vigueur » est la dernière `approved` ou `applied` ; c'est elle que
`GET /api/machine/config` envoie ([§6](#la-configuration-signée-contrat-115-anh-141)).

### `machines`

| Champ | Rôle |
|---|---|
| `name`, `location` | Nom, lieu. |
| `authenticationEnabled` | `false` refuse l'authentification ; absent ou `true` l'autorise sous réserve d'une clé valide et d'une machine non supprimée. Distinct de `status` et de `programsEnabled`. Aucun nouveau contrôle public/UI de ce champ. |
| `status` | `"online"` \| `"offline"` \| `"in_session"`. |
| `lastHeartbeat` | ms Unix du dernier heartbeat. |
| `isDeleted`, `deletedAt`, `deletedBy` | Suppression douce. |
| `programsEnabled` | Rapporté par le Pi : accepte-t-il les séances auto ? |
| `profilesDigest` | Rapporté par le Pi avec ses programmes depuis le contrat 1.12 : l'empreinte SHA-256 du contenu entier de sa liste, celle que tient `machine_profiles`. Un lancement auto l'enregistre ([Lancement lié à la liste](#lancement-lié-à-la-liste-de-programmes-contrat-112)). Absent : une console antérieure (son envoi efface le champ), ou rien encore reçu. |
| `programmeCatalog` | Rapporté par le Pi avec ses programmes depuis le contrat 1.11 (ANH-138) : `{revision, rejected: [{profileId, reason}], reportedAt}`. `revision` est la révision du catalogue signé que la machine a acceptée, ou `null` quand elle tourne sur ses programmes de secours (aucun catalogue signé jamais reçu) ; `rejected`, les programmes qu'elle a refusés et pourquoi ; `reportedAt`, la date de réception. Absent : une console antérieure, qui n'en dit rien (son envoi efface le champ). Rendu par `training.getMachineLive`. |
| `live` | Dernier état rapporté par le Pi (voir ci-dessous). |
| `softwareVersion` | Version logicielle annoncée par le Pi dans son heartbeat (tag git, par exemple `pi-0.4.2`). Absente tant qu'aucun heartbeat ne l'a donnée, et effacée si le dernier heartbeat n'en portait pas de bien formée. |
| `contractVersion` | Version du contrat machine annoncée par le Pi : l'en-tête `X-Anheart-Contract` du dernier heartbeat accepté. |
| `lastVersionSeenAt` | ms Unix du dernier heartbeat qui a actualisé les versions rapportées. |
| `configHash` | Depuis le contrat 1.15 (ANH-141) : `config_hash` du dernier heartbeat accepté, l'empreinte de la révision de configuration que la console applique ; `null` pour une console qui tourne sur son `.env` ; absent quand le heartbeat n'en portait pas de bien formée (64 chiffres hexadécimaux minuscules). Comparé à la révision en vigueur pour « configuration appliquée ≠ approuvée ». |
| `medicalParametersVersion` | Version médicale annoncée par `medical_parameters_version` dans le heartbeat. Une chaîne est la version que le Pi annonce après sa vérification locale du fichier signé ; `null` est classé non signé ; l'absence signifie qu'aucune version bien formée n'a été retenue. |

Index : `by_status`, `by_is_deleted`, `by_organization`. Une machine ne porte aucune clé : ses clés sont dans [`machine_api_keys`](#machine_api_keys--les-clés-des-machines-anh-165), seul endroit où une requête machine est authentifiée (ANH-238). Les anciens champs `apiKey` et `apiKeySelector`, et leurs index `by_api_key` et `by_apiKeySelector`, ont quitté le schéma une fois la migration passée sur les deux déploiements ([§8](#migration-des-clés-machine-anh-165)).

Les réponses de `machines.getMachine`, `training.listLaunchableMachines` et
`training.getMachineLive` calculent aussi `medicalParametersStatus` et
`medicalParametersReferenceVersion` à la lecture ; ces deux valeurs ne sont
pas stockées dans `machines`. Les statuts sont `unknown` (champ absent),
`unsigned` (champ `null`), `no_reference` (version de la machine mais aucun
registre courant), `current` (versions égales), `obsolete` (version de la
machine plus ancienne) et `ahead` (version de la machine plus récente). La
référence est la version courante du registre, ou `null`.

**`live`** (validateur `liveStateValidator`) :

| Champ | Contenu envoyé par le Pi |
|---|---|
| `runMode` | `repos`, `manuel`, `seance`, `arret`. |
| `phase` | `baseline`, `warmup`, `hold`, `cooldown`, `recovery`, `done`. |
| `bpm` | **Absent** quand le Pi n'a pas de FC fraîche et fiable (jamais une valeur périmée). |
| `motorRpm`, `outputRpm` | Vitesse **mesurée**, arbre moteur et bras (moteur / 49,79). |
| `setpointMotorRpm` | Consigne, tr/min moteur. |
| `gLoad` | Charge g au rayon configuré. |
| `safetyAction` | Nom en minuscules de l'action de sécurité du Pi : `none`, `freeze`, `reduce`, `ramp_down`, `quick_stop`, `go_silent`. |
| `driveState` | État du variateur (minuscules). |
| `sessionId` | Id Convex de la séance en cours, si connu. |
| `updatedAt` | Posé par Convex à la réception. |

### `machine_api_keys` : les clés des machines (ANH-165)

Une machine peut avoir **plusieurs clés valides à la fois** : c'est le
chevauchement d'une rotation, pendant lequel l'ancienne clé et la nouvelle
ouvrent toutes deux les routes machine. Chaque clé se révoque seule et peut
expirer. La clé en clair n'est jamais gardée : seulement son sélecteur public,
un vérificateur salé et un préfixe à afficher. Elle n'est montrée qu'une fois,
dans la réponse de l'appel qui l'a créée.

| Champ | Rôle |
|---|---|
| `machineId` | La machine. La ligne ne porte pas d'`organizationId` : l'organisation d'une clé est celle de sa machine, lue à chaque appel, comme pour `machine_heartbeats`. |
| `selector` | Partie publique de la clé `anh1.<sélecteur>.<secret>` (128 bits aléatoires) : ce par quoi une requête cherche sa clé. Seule, elle n'ouvre rien. |
| `keyHash` | `hmac-sha256:1:<sel>:<digest>` de la clé entière, vérifié par `crypto.subtle.verify` (§6). |
| `prefix` | Ce que la fiche de la machine montre : `anh1.` suivi des 8 premiers caractères du sélecteur (par exemple `anh1.3f9c01ab`). |
| `createdAt`, `createdBy` | Création et son auteur. Pas d'auteur pour une clé créée en ligne de commande (`createKeyByOperator`) ou déplacée par la migration d'ANH-165 (passée en octobre 2026, retirée depuis) ; pour cette dernière, `createdAt` est la date du déplacement, celle de l'émission n'étant pas connue. |
| `expiresAt` | Optionnel. Dès cet instant (§6), la clé n'ouvre plus rien, que la tâche l'ait révoquée ou non. Posé à la création (d'une heure à dix ans plus tard, compté sur l'horloge du serveur), ou par la rotation qui remplace la clé (fin du chevauchement). |
| `revokedAt`, `revokedBy` | La clé n'ouvre plus rien : révoquée par quelqu'un (`revokedBy`), par une rotation sans chevauchement (`revokedBy` est alors l'auteur de la rotation), ou par la tâche `revoke-expired-machine-keys` une fois son expiration passée (sans `revokedBy`). |
| `replacedBy` | La clé créée par la rotation qui a retiré celle-ci. |
| `lastUsedAt` | Dernière requête que la clé a ouverte, écrite **au plus une fois par minute** (§6). |

Index : `by_selector` (l'authentification), `by_machine` (la liste de la
fiche), `by_machine_and_revoked` (les clés qu'une rotation retire),
`by_revoked_and_expiry` (la tâche). Le ticket demandait un index sur
l'empreinte (`by_key_hash`) : l'empreinte est salée (ANH-121), elle change à
chaque calcul et ne peut pas servir à chercher une clé. La recherche se fait
par le sélecteur, puis l'empreinte est vérifiée.

### `machine_pairing_codes` : les codes d'appairage (ANH-115)

Une console qui n'a pas encore de clé la reçoit par un code d'appairage au
lieu d'une clé copiée à la main ([§6](#lappairage-dune-console-contrat-117-anh-115)).
Le code n'est jamais gardé : seulement son empreinte scrypt salée. Il est
montré une fois, dans la réponse de l'action qui l'a tiré.

| Champ | Rôle |
|---|---|
| `machineId`, `organizationId` | La machine du code et son organisation au moment de l'émission. Une machine sans organisation (d'avant ANH-114) n'en reçoit pas. |
| `serialPi` | Le numéro de série du Pi que nomme le registre de la machine à l'émission, tel qu'il est comparé : sans espaces de tête ni de fin, en minuscules. Le seul Pi que le code sert. |
| `salt`, `hash` | Sel de 16 octets et scrypt de 32 octets du code (N = 2^15, r = 8, p = 1), en base 64. |
| `createdBy`, `createdAt`, `expiresAt` | L'admin qui l'a demandé, quand, et la fin de sa validité, 30 minutes plus tard. |
| `failures` | Codes faux envoyés pour ce numéro de série pendant qu'il était ouvert. Le cinquième le brûle. |
| `closedAt`, `closedAs`, `closedBy` | Le code ne sert plus : `claimed` (échangé contre une clé), `replaced` (un code plus récent de la machine), `revoked` (depuis le site, `closedBy`) ou `burned` (ses codes faux). Absents tant qu'il est ouvert ; un code ouvert dont `expiresAt` est passé est expiré. |
| `keyId` | La clé de `machine_api_keys` que le code a donnée. |

Index : `by_serial_and_closed` (ce qu'une demande d'appairage cherche),
`by_machine_and_closed` (le code ouvert d'une machine). Une machine a au plus
un code ouvert : en émettre un ferme les autres.

### `machine_commissioning` : les mises en service (ANH-115)

Ce que la console d'une machine a jugé et lu à sa mise en service, comparé au
registre ([§6](#la-mise-en-service-dune-machine-contrat-118-anh-115)). Écrit
une fois par `machineCommissioning.record`, jamais modifié.

| Champ | Rôle |
|---|---|
| `machineId`, `organizationId` | La machine et son organisation au moment de l'enregistrement. |
| `recordedAt` | L'horloge du serveur à l'enregistrement. |
| `ranAt` | La fin des contrôles à l'horloge de la console : une seule mise en service par machine et par fin, un rapport renvoyé est refusé. |
| `operator`, `attestedBy` | Qui a lancé la mise en service à la console et qui y a attesté l'arrêt d'urgence : des identifiants d'utilisateurs, opérateurs habilités de la machine à l'enregistrement. |
| `verdict`, `findings` | `conforming` sans aucun écart, `nonconforming` sinon ; chaque écart `{id, expected, read}`. |
| `payload` | Le texte canonique de l'enregistrement (`commissioningPayload`, `kind: "commissioning_record"`) : la référence du registre, le rapport de la console, le verdict et les écarts. |
| `signature` | Sa signature Ed25519 sur le canal du catalogue, en base 64 ; `null` sans clé utilisable. |

Index : `by_machine_and_recorded_at` (les mises en service d'une machine),
`by_machine_and_ran_at` (un rapport renvoyé),
`by_organization`.

### `machine_operators` et `machine_devices` : qui agit à la console (ANH-152)

La console de la machine exige depuis ANH-152 une connexion nommée : un
opérateur choisit son nom et tape son code, sur une tablette dont le jeton
est connu. Ces deux tables disent qui, et depuis quelles tablettes. La
console n'en reçoit qu'une copie signée
([§6](#la-liste-des-opérateurs-signée-contrat-113-anh-152)) et décide seule
avec elle, hors ligne compris.

`machine_operators`, une ligne par machine et par membre :

| Champ | Rôle |
|---|---|
| `organizationId`, `machineId`, `userId` | La machine, son organisation, le membre. |
| `operatorCode` | Optionnel. `{algorithm: "scrypt", n, r, p, salt, hash}` : le haché scrypt du code de console, sel de 16 octets et empreinte de 32 octets en base64, avec ses paramètres (`code` de l'entrée `operator_list` du contrat). Posé par l'opérateur seul (`consoleCodes.setMyOperatorCode`), jamais servi au site. Absent : l'opérateur n'a pas encore choisi de code, la console ne le liste pas. |
| `codeSetAt` | Quand ce code a été posé. |
| `enabledAt`, `enabledBy` | La dernière activation et son auteur (un admin). |
| `disabledAt`, `disabledBy` | Absents tant que l'opérateur est activé ; posés par une désactivation, effacés par une nouvelle activation. Le départ du membre pose `disabledAt` seul et efface aussi `operatorCode` et `codeSetAt`. |
| `trainedAt` | Optionnel, la formation de l'opérateur sur cette machine : écrit par ANH-106, lu par personne aujourd'hui. |

Index : `by_machine` (la fiche, la liste signée), `by_user` (le code d'une
personne, ses machines), `by_machine_and_user` (une ligne précise).

`machine_devices`, une ligne par tablette :

| Champ | Rôle |
|---|---|
| `organizationId`, `machineId` | La machine et son organisation. |
| `name` | Le nom donné sur le site (1 à 100 caractères). |
| `tokenSha256` | SHA-256 en hexadécimal du jeton `anhd1.<64 chiffres hexadécimaux>` (32 octets aléatoires). Le jeton n'est montré qu'une fois, dans la réponse de `createDevice`. Un haché simple suffit : un jeton aléatoire de 256 bits ne se devine pas, contrairement à un code de 6 chiffres. |
| `prefix` | Ce que la fiche montre : `anhd1.` et les 8 premiers chiffres. |
| `createdAt`, `createdBy` | Création et son auteur. |
| `revokedAt`, `revokedBy` | La tablette n'ouvre plus rien dès la synchronisation suivante de la console. |

Index : `by_machine`.

### `sessions`

| Champ | Rôle |
|---|---|
| `machineId` | Machine. |
| `userId` | Pratiquant. Toujours présent pour un lancement auto distant ; **absent** pour une séance de banc lestée lancée du site (ANH-250), qui ne nomme personne. Pour une séance démarrée à la machine, le passager que la console a pris dans le roster (ANH-84) ; **absent** pour une séance de banc, qui ne nomme personne, et quand le passager nommé n'a plus le droit sur la machine à la déclaration de la séance (voir plus bas). |
| `startedById` | Qui a lancé (site). |
| `status` | `pending` → `active` → `completed` ou `failed`. Une séance `active` dont Convex n'a plus de nouvelles depuis 10 min passe `interrupted` (fin inconnue) ; elle redevient `active` au premier heartbeat de sa machine qui la nomme, et passe `completed` ou `failed` quand la machine envoie sa fin ([Tâche planifiée](#7-tâche-planifiée)). Un lancement `pending` que Convex refuse avant que la machine l'arme (attente de plus de 5 min, droit retiré...) passe directement `failed`, avec `endCode` ([Revérification à l'armement](#revérification-à-larmement-anh-144)). |
| `startedAt`, `endedAt` | ms Unix. Le site les lit comme des dates du serveur. Pour une séance dont la machine dit l'âge, ce que fait la console de ce dépôt pour toute séance en cours, les deux sont placées sur l'horloge du serveur ([Deux horloges](#deux-horloges)). Avec une console antérieure, qui ne le dit pas : `startedAt` en est une pour une séance lancée du site (la réception de la confirmation de la machine), et c'est la date écrite par la machine pour une séance démarrée à la machine ; `endedAt` est la date écrite par la machine quand elle en envoie une, sinon la réception. |
| `machineStartedAt` | Le début tel que **la machine** l'a daté, sur son horloge (ms Unix), pour une séance dont la machine a dit l'âge. Présent seulement dans ce cas : c'est ce champ qui dit qu'une séance a un axe machine ([Deux horloges](#deux-horloges)). |
| `channels`, `sampleRate`, `notes` | `channels` vaut `["ECG"]` pour une séance d'entraînement. `sampleRate` n'est plus écrit : il ne reste que sur les séances de l'ancien mode. `notes` contient `Occupancy: bench/occupied` pour une séance locale qui déclare l'occupation ; une attribution indisponible à l'enregistrement est également tracée. |
| `kind` | `auto` \| `manual`. **Absent** = séance de l'ancien mode d'enregistrement ECG (historique) : `getSession`, `listSessions`, `listSessionsPaginated` et `getTrainingSession` la rapportent `recording`. Le schéma refuse d'écrire cette valeur. |
| `origin` | `remote` (site) \| `local` (machine). |
| `profileId`, `profileName`, `zoneLowBpm`, `zoneHighBpm`, `totalDurationS` | Programme lancé. |
| `subjectHrMax`, `subjectAge`, `subjectLabel` | FC max retenue, âge, nom du pratiquant. |
| `operatorName` | Qui a lancé. Pour une séance démarrée à la console, le nom tapé par une console antérieure à ANH-152 ; absent quand `operatorId` est posé. |
| `operatorId` | Depuis ANH-152 (contrat 1.13), le compte de l'opérateur connecté à la console, gardé seulement s'il est un opérateur de la machine (`machine_operators`). `getTrainingSession` en sert le nom à la place de `operatorName` : le nom est résolu ici, jamais stocké. |
| `profilesDigest` | Un lancement auto du tableau de bord, depuis le contrat 1.12 : l'empreinte de la liste de programmes de la machine au lancement, revérifiée quand elle l'arme (`programme_changed`). Absent quand la machine n'en avait envoyé aucune. |
| `localRef` | Clé d'idempotence côté Pi (séances locales). |
| `stopRequestedAt` | Posé par `requestStop` : le Pi le lit et arrête. |
| `endReason` | Raison de fin donnée par le Pi (ou « Cancelled before start by … », ou la phrase d'un refus à l'armement, par exemple « expired before the machine armed it »). |
| `endCode` | Code stable d'un lancement refusé avant que sa machine l'arme (ANH-144) : `expired_before_start`, `right_revoked_before_start`... ([Revérification à l'armement](#revérification-à-larmement-anh-144)). Le site le traduit. Depuis ANH-102, aussi `cancelled_before_start` (annulé sur le site pendant qu'il attendait, `requestStop`) et `refused_by_machine` (fin échouée de la machine, sur une séance encore `pending`, dont la raison commence par `refusee par la machine : `) ; le site dit alors `endReason`, et la page de la séance dit, pour le premier, que le lancement a été annulé depuis le site. Absent sur toute autre séance, et sur ces deux fins écrites avant leurs codes. |
| `interruptedAt` | Quand la tâche planifiée a marqué la séance `interrupted` (horloge du serveur). Présent exactement tant que la séance l'est. |
| `ballast` | `{massKg}` : une séance de banc lestée lancée du site (ANH-250, `launchBenchSession`), `kind: manual`, `origin: remote`, capsule lestée et aucune personne à bord. `massKg` est la masse déclarée par le lanceur, en kg, ou `null` s'il n'en a pas donné ; jamais mesurée, rien ne décide sur elle. Absent sur toute autre séance. Une telle séance ne prend jamais de retour du passager (`personOnBoard` est faux, quelle que soit sa note). |

Index : `by_user`, `by_user_and_status` (les séances ouvertes d'un
pratiquant : une à la fois, ANH-144), `by_machine`, `by_machine_and_status`,
`by_machine_and_local_ref`, `by_started_by`, `by_organization`,
`by_status_and_organization` (les séances actives ou en attente d'une
organisation, ou de toutes : ce que compte `dashboard.counters`, et les
séances actives que parcourt la tâche planifiée). Pour les
listes de séances (ANH-158, ANH-227, [§5](#sessionsts-lectures-seulement)), dix index
qui finissent tous par `startedAt` : `by_started`, `by_status_and_started`,
`by_organization_and_started`, `by_organization_and_status_and_started`,
`by_user_and_started`, `by_machine_and_started`,
`by_organization_and_machine_and_started`,
`by_organization_and_machine_and_status_and_started`,
`by_organization_and_user_and_started`,
`by_organization_and_user_and_status_and_started`. Les quatre derniers servent
à la fusion bornée des listes courtes du gestionnaire : organisation, machine
ou pratiquant et, si demandé, statut sont dans la plage d'index, sans filtre
après lecture. Convex les construit au
déploiement, sur les séances déjà présentes ; aucune migration n'est à lancer.
Ils n'ont encore été poussés sur aucun déploiement : seuls les tests en mémoire
les ont lus. Il en va de même de `by_user_and_status` et du champ `endCode`
(ANH-144), facultatif : les séances déjà présentes n'en ont pas.

Pour une nouvelle séance locale, l'attribution suit les droits courants du roster
de la machine. La console locale y nomme le passager qu'elle a pris dans ce roster
(`userId`, plus `subjectLabel` tant qu'elle a son nom en mémoire), depuis ANH-84 ; une
séance de banc ne nomme personne. Si elle ne peut pas être confirmée, la séance est conservée sans
passager ni libellé d'identité déclaré, avec la mention
`Passenger attribution unavailable at registration` dans `notes`. Les données
de séance restent disponibles selon les droits habituels sur la machine.
Une retransmission de la même référence locale retrouve la séance déjà créée,
sans modifier son attribution historique. Cette règle est appliquée dans le
source d'ANH-180 ; son effet en production dépend du redéploiement ANH-82.

### `training_telemetry` : télémétrie à 1 Hz

`sessionId`, `machineId`, `t`, `elapsedS`, `phase`, `bpm` (absent = pas de FC
fiable), `motorRpm`, `outputRpm`, `setpointMotorRpm`, `gLoad`, `safetyAction`.
Index `by_session_and_t`. Un point dont l'`elapsedS` est négatif n'est pas
stocké et compte dans `rejected`, sans refuser le reste du lot : seul un
client fautif en envoie un (le Pi saute de tels ticks,
`raspberry-pi/src/record/upload.py`).

**Une ligne par `(sessionId, t)`.** Un point envoyé une seconde fois (réponse
perdue, console redémarrée) n'est pas inséré de nouveau : la ligne déjà là
reste telle qu'elle est, avec la date à laquelle le serveur l'a reçue la
première fois (`storeTelemetry`).

`t` est une date en ms Unix **sur l'horloge de la machine**. C'est l'identité
du point et son rang dans la séance. Ce qu'elle vaut dépend de la console :

- la console de ce dépôt, qui dit l'âge de sa séance, y écrit le début
  qu'elle a daté plus le temps écoulé sur son horloge monotone. Les lectures
  (`getSessionTelemetry`, `lastMeasuredAt`) placent alors `t` sur l'horloge
  du serveur (voir [Deux horloges](#deux-horloges)) ;
- une console antérieure, qui ne dit pas cet âge, y écrit l'heure murale de
  la machine à l'instant de la mesure. `t` est stocké et servi tel quel : il
  sert à l'axe des courbes et à dire quand un point a été **mesuré**
  (`lastMeasuredAt`).

Dans les deux cas `t` ne dit pas qu'une séance envoie encore : la date de
**réception** d'un point est le `_creationTime` que Convex donne à sa ligne
(`lastSignalAt`). Le site exige les deux, mesure et réception, pour afficher
une valeur comme actuelle (voir `getTrainingSession`).

### `training_events` : événements d'une séance

Les événements de l'enregistrement local d'une séance, tels que la machine les
relit dans son journal : verdicts, refus, phases, défauts du variateur,
commandes distantes, pré-vol, avertissements, fin.

`sessionId`, `machineId`, `seq`, `t` (ms Unix sur l'horloge de la machine,
lu comme `training_telemetry.t`), `kind`, `detail`, `actor` (`system`, `remote`
ou un identifiant opaque d'opérateur, jamais un nom ; depuis ANH-152,
l'identifiant du compte de l'opérateur connecté, ou `device:<id>` pour un
E-STOP ou un STOP fait depuis une tablette sans opérateur connecté). Index
`by_session_and_seq`, `by_session_and_t` (les événements autour d'un
incident, ANH-145) et `by_organization`.

`seq` est le numéro de l'événement parmi ceux que la console envoie de
l'enregistrement (999 999 au plus) : les signaux de présence et les
événements datés d'avant le départ n'en prennent pas, une ligne qu'elle ne
peut pas lire en prend un quand même, si bien que les numéros envoyés
peuvent laisser des trous (`read_events`,
`raspberry-pi/src/record/upload.py`). **Une ligne par
`(sessionId, seq)`** : un événement envoyé une seconde fois n'est pas inséré
de nouveau (`storeEvents`). Une seule fonction publique la lit :
`incidents.get`, pour les événements à 60 s au plus de l'instant d'un
incident, à qui peut lire la séance. Seuls les événements d'une
séance y arrivent, ceux de son enregistrement : rien de ce que la console
noterait hors séance n'est envoyé. Le retour du passager que la console
envoie par la même route (`kind: "feedback"`, contrat 1.7) n'y est jamais
écrit : il va dans [`session_feedback`](#session_feedback--retour-du-passager-après-une-séance-anh-146).

### `session_summaries_v2` : résumé d'une séance d'entraînement (ANH-89)

Une ligne par séance terminée (`completed` ou `failed`) d'entraînement (`auto`
ou `manual`), écrite par les seules fonctions internes de `sessionReports.ts` :
`organizationId` (celui de la séance), `sessionId`, `source`, `computedAt`,
`recordProblem` facultatif, `figures`. Index `by_session` et
`by_organization`. L'ancienne table `session_summaries` reste en lecture seule
([plus bas](#historique-de-lancien-mode-denregistrement-ecg-lecture-seule)).

**Deux sources, une seule ligne.**

Une séance d'entraînement terminée avant son départ n'a pas de résumé :
annulation en attente, refus d'armement connu ou refus de la machine.
`endedBeforeStart` reprend le prédicat de `machineRegistry.ts` ; son absence
est présentée comme « Non démarrée », et non comme un calcul à venir.

1. **Provisoire** (`source: "telemetry"`) : quand la machine envoie la fin de
   la séance, `endTrainingSession` planifie `summarizeTelemetry`, qui lit la
   télémétrie à 1 Hz (par pages de 1000 points, 22 pages au plus, soit six
   heures) et les événements `verdict` (par pages de 500, 20 pages au plus).
   La console n'envoie la fin qu'une fois sa télémétrie acquittée
   ([raspberry-pi.md, 8.2](raspberry-pi.md#82-dans-quel-ordre)) ; un point
   arrivé après la fin n'entre pas dans le résumé provisoire.
2. **Final** (`source: "record"`) : dès que les trois fichiers qu'il lit
   (`manifest.json`, `ticks.csv`, `events.jsonl`) de l'enregistrement déposé
   sont vérifiés, `recordStorage.finishVerification` planifie
   `summarizeRecord`, sans attendre les blocs bruts. Il remplace le résumé
   provisoire si au moins un tic de séance (`t > 0`) est lu ; un résumé
   provisoire ne remplace jamais un résumé final.

Les deux calculs sont idempotents : recalculés sur les mêmes lignes ou les
mêmes fichiers vérifiés (immuables), ils donnent le même résumé, seule
`computedAt` change. Le calcul final est borné quelle que soit la taille de
l'enregistrement : le manifeste (2 Mio au plus) est lu entier, `ticks.csv` et
`events.jsonl` (16 Mio au plus chacun) tranche par tranche de 1 Mio et ligne
par ligne. Les fichiers sont ouverts, contrôlés et lus l'un après l'autre :
manifeste, puis tics, puis événements ; chaque fichier est relâché avant
d'ouvrir le suivant. L'absence et la taille sont contrôlées avant de lire
son contenu. Aucun bloc brut n'est ouvert, qu'il y en ait 3 ou 36 000. Un
enregistrement illisible (fichier absent du stockage, trop grand, manifeste
qui n'est pas un objet JSON, octets qui ne sont pas de l'UTF-8, en-tête de
`ticks.csv` sans les colonnes lues) laisse le résumé provisoire, avec la raison
dans `recordProblem` (un code, jamais un contenu) : `missing_file`,
`too_large`, `invalid_manifest`, `invalid_encoding`, `invalid_ticks`.
Un en-tête valide sans tic de séance (en-tête seul ou seulement des tics
`t <= 0`) donne `no_session_ticks` : aucun final vide ne remplace le
provisoire. Une exception inattendue de stockage, de lecture ou de calcul
donne `summary_failed` et termine l'action sans relancer l'exception ; le
journal ne porte que l'identifiant de séance et ce code. Ces problèmes ne
modifient jamais un résumé final existant. Sans résumé provisoire,
`noteRecordProblem` n'écrit rien. La suppression d'un dépôt
(`recordStorage.remove`, rétention) ne supprime pas le résumé, comme elle
laisse la séance et sa télémétrie ; la durée de conservation relève d'ANH-172.

**Ce que contient `figures`, et d'où vient chaque définition**
(`convex/lib/sessionSummary.ts` les cite une par une) :

| Champ | Définition | Source de la définition |
|---|---|---|
| `durationS` | `t` du dernier tic de séance (`t > 0`), horloge monotone de l'enregistrement | [enregistrement.md, Tics](enregistrement.md#tics-5-hz) |
| `heartRate` | min, moyenne arithmétique, max de `hr_confirmed` sur les tics qui la portent (provisoire : `bpm` des points) | `TelemetrySnapshot.live_bpm` (`raspberry-pi/src/training/types.py`), écrit par `_row` (`raspberry-pi/src/record/session.py`) |
| `zone` | temps dans, au-dessus et en dessous de `[zone_low_bpm, zone_high_bpm]`, bornes comprises, arrondis à 0,1 s ; `null` sans programme (séance manuelle). Résumé final : les compteurs de la console quand le manifeste porte les trois (`end_observation.zone_in_s`, `zone_above_s`, `zone_below_s`, nombres finis positifs ou nuls), avec `source: "console"` ; sinon (enregistrement plus ancien, compteurs absents, partiels ou invalides) le recalcul sur les tics, avec `source: "ticks"` : chaque tic ajoute le temps écoulé depuis le tic précédent selon sa FC confirmée, un tic sans FC confirmée ne compte nulle part. Résumé provisoire : le même recalcul sur les points, sans `source`. Un résumé final calculé avant ce champ n'a pas de `source` et reste valide | `TrainingRuntime._accumulate` (`raspberry-pi/src/training/runtime.py`), `ZoneCounters` (`types.py`) ; compteurs écrits par `_end` (`raspberry-pi/src/record/session.py`), [enregistrement.md, Contexte commun](enregistrement.md#contexte-commun-aux-deux-producteurs) |
| `maxOutputRpm`, `maxMotorRpm` | maximum de la vitesse mesurée du bras et du moteur, en valeur absolue | colonnes `output_rpm`, `measured_motor_rpm` |
| `reference.maxG`, `legTip.maxG` | maximum de `g_reference` et `g_leg_tip` : accélération **centripète** ω²r/9,80665 au rayon de référence et à la pointe du pied, pas la résultante avec la pesanteur (provisoire : `gLoad`, au rayon de référence seulement) | `output_rpm_to_g` (`raspberry-pi/src/units.py`) |
| `reference.maxGRate`, `legTip.maxGRate` | variation de g max : sur chaque fenêtre de 1 s (5 intervalles, 6 tics consécutifs) dont tous les tics sont jugés (mesure fraîche, pas de silence, ni `QUICK_STOP` ni `GO_SILENT`, variateur `OPERATION_ENABLED`, vitesse moteur au moins la consigne minimale du programme, 55 tr/min sans programme), \|g fin − g début\| / durée ; `null` dans le résumé provisoire ou si aucune fenêtre mesurable n'existe dans l'enregistrement | `arm_windows` (`simulation/invariants.py`) ; 55 tr/min : `min_run_motor_rpm` de `raspberry-pi/config/motion_limits.json` |
| `radiusM`, `legTip.measured` | rayons et rayon de la pointe mesuré ou estimé, si le manifeste porte la géométrie (la simulation ; la console écrit `geometry: null`) | [enregistrement.md, Contexte commun](enregistrement.md#contexte-commun-aux-deux-producteurs) |
| `verdicts`, `verdictsOmitted` | chaque règle de sécurité apparue sur un tic de séance, dans l'ordre d'apparition, avec l'action la plus sévère vue avec elle (32 règles gardées, les autres comptées) ; provisoire : les événements `verdict` | `rules_seen` (`simulation/invariants.py`), ordre de `SafetyAction` (`types.py`) |
| `endReason`, `endRule` | `end_reason` du manifeste (provisoire : `endReason` de la séance) ; pour une fin `safety_verdict`, la règle du premier tic `ending` ou `finished`, sinon celle du tic de séance immédiatement précédent ; `null` si aucun des deux ne porte une règle ou sans tic de fin lu, sans repli sur une règle plus ancienne | `EndReason` (`raspberry-pi/src/training/runtime.py`) |
| `warnings` | `record_degraded` (l'enregistrement dit lui-même qu'il lui manque des données), `lines_skipped` (lignes illisibles ignorées), `telemetry_truncated` (points encore à lire après 22 pages), `events_truncated` (événements encore à lire après 20 pages), `ticks_out_of_order` (tics ou points dont le temps ne progresse pas) | [enregistrement.md, Événements](enregistrement.md#événements) |

Un tic dont `t` n'est pas strictement supérieur au temps du dernier tic
retenu, de séance ou d'avant le départ, est ignoré pour toutes les figures
et compté pour l'avertissement `ticks_out_of_order`. La même règle vaut pour
les points de télémétrie. L'intervalle en zone part toujours du dernier tic
retenu : `[0, 10, 5, 6]` donne 10 s en zone et une durée de 10 s.
L'historique ne dessine aucune barre quand `durationS` vaut `null`, même si
`inZoneS` vaut 0 : une absence n'est jamais représentée par zéro.

La carte et le rapport disent « après l'enregistrement » pour une variation
de g absente seulement si le résumé est provisoire sans `recordProblem`.
Sur un résumé final, ils disent « aucune fenêtre mesurable » et rappellent
les conditions des six tics ; sur un provisoire avec `recordProblem`,
« non disponible », car l'enregistrement n'a pas pu être lu. Une valeur
présente reste affichée en g/s, quelle que soit la source.

La page Rapports liste les séances `completed` lisibles, avec **Voir** pour
toutes et **Rapport PDF** seulement pour `auto` ou `manual`. Une ancienne
séance ECG (`recording`) porte une mention d'absence de rapport ; son URL
`/dashboard/sessions/{id}/report` affiche cette explication et un retour à la
séance, sans rapport vide ni bouton d'impression. La page indique aussi où
ouvrir le rapport d'une séance `failed`, absente de cette liste :
**Sessions > Échouées**, l'œil « Voir le rapport » de sa ligne, puis **Résumé de la séance > Rapport PDF**,
ou l'historique du passager depuis sa fiche si le rôle permet de la lire.

Écarts connus avec la console, vérifiés le 14 octobre 2026 sur quatre
scénarios de la simulation (`auto_jog_150_nominal`,
`auto_jog_150_leg_tip_estimate`, `hr_critical`, `estop_manual_27`). Le temps
en zone n'en est plus un quand le manifeste porte les compteurs de la
console : le résumé final les reprend tels quels (`source: "console"`), et
`hr_critical` rejoué le 23 octobre 2026 donne 104 s dans la zone, 30 s
au-dessus et 1078,2 s en dessous, exactement les compteurs du runtime
(0 s d'écart sur 1212,2 s). L'écart demeure pour un enregistrement écrit
avant ces compteurs (`source: "ticks"`) : la FC confirmée de l'enregistrement
y est classée, alors que la console classe la FC filtrée de son suivi
(`HeartRateTracker.usable`), qui n'est pas enregistrée ; sur le même
enregistrement de `hr_critical` privé des trois champs, 103 s dans la zone et
1079,2 s en dessous, soit 1 s d'écart, aucun pour `auto_jog_150_nominal`.
La variation de g est calculée sur les colonnes g écrites à quatre décimales,
la simulation sur la vitesse moteur (écart au quatrième chiffre). Les maxima
de vitesse et de g, les règles et la règle de fin y sont identiques.

**Pas encore dans le résumé** : le résultat du pré-vol (ANH-142), que
l'enregistrement de séance ne porte pas (il est écrit au journal de la console
et son verdict part dans le battement de cœur, `preflight_last`). Il sera un champ de `figures` calculé par
`convex/lib/sessionSummary.ts` ; le rapport dit déjà qu'il manque. Le retour
du passager (ANH-146) n'est pas un chiffre du résumé : il a sa propre table,
[`session_feedback`](#session_feedback--retour-du-passager-après-une-séance-anh-146),
lue à côté du résumé.

### `session_feedback` : retour du passager après une séance (ANH-146)

Une ligne par séance au plus, écrite par les seules mutations de
[`sessionFeedback.ts`](#sessionfeedbackts-retour-du-passager-anh-146) :
`organizationId` (celui de la séance), `sessionId`, `nauseaScore` et
`dizzinessScore` (entiers de 0 à 10), `comfort` (`good`, `acceptable` ou
`bad`), `freeText` facultatif (500 caractères au plus une fois rogné, jamais
vide), `submittedBy` (`rider` depuis le site, `operator` depuis la console de
la machine) et `submittedAt` (horloge du serveur). Index `by_session`
(l'unicité : chaque écriture lit d'abord la ligne de la séance et la
remplace), `by_organization_and_submittedAt` et `by_submittedAt` (l'export,
du plus récent au plus ancien). Pas de ligne : pas de retour, ce que le site
affiche « Non renseigné ».

L'échelle a une source unique, [`contracts/feedback.json`](../contracts/feedback.json),
lue et vérifiée au chargement par `convex/lib/feedback.ts`, pour Convex et le
site : bornes, un libellé par niveau en français et en anglais (« Nausée »,
« Malaise ou vertige »), libellés du ressenti, longueur du texte, fenêtre de
24 h. Ces libellés sont **provisoires, sans validité médicale**
(`[MED]`, à valider avec ANH-98) ; le contrat ne porte aucun seuil.

Règles :

- **Séances concernées** : une séance d'entraînement avec une personne à
  bord (`personOnBoard` de `convex/lib/machineRegistry.ts` : automatique, ou
  manuelle dont `notes` contient exactement `Occupancy: occupied`). Une
  séance d'atelier ou de l'ancien mode d'enregistrement n'en a jamais.
- **Quand** : une fois la séance terminée (`completed` ou `failed`, avec
  `endedAt`), et pendant 24 h après `endedAt`, mesurées sur l'horloge du
  serveur. Avant la fin, ou après la fenêtre, toute écriture est refusée.
- **Une seule ligne** : la dernière écriture dans la fenêtre gagne, qu'elle
  vienne du passager ou de l'opérateur ; la ligne est remplacée entière (un
  texte absent de la nouvelle saisie disparaît).
- **Qui lit** : qui peut lire la séance (`canAccessSession`) : son
  passager, qui accède à sa machine dans son organisation, l'admin Anheart.
  L'historique d'un passager (`riderHistory`) porte la note de nausée de
  chaque séance sous les mêmes droits.

**Donnée de santé.** Les deux notes, le ressenti et le texte ne sont écrits
que dans cette table. Ils ne vont jamais dans `training_events`, dans
l'enregistrement de séance du Pi, dans un journal, un message d'erreur, une
notification, les détails d'une ligne d'audit (l'action
`session.feedback_submitted` n'en porte aucun), une URL ou un nom de fichier.
L'export n'en sort que les notes et le ressenti, avec des identifiants, sans
nom, sans adresse et sans le texte libre.

### `machine_logbook` : carnet de bord des machines (ANH-149)

Une ligne du temps par machine : `machineId`, `organizationId` (celle de la
machine quand l'entrée est écrite), `at` (quand c'est arrivé : l'horloge du
serveur, ou la date qu'un admin donne à une entrée écrite à la main, jamais
dans le futur), `kind`, `summary` (une ligne, 3 à 200 caractères), `details?`
(3 à 2000 caractères), `by?` (l'utilisateur qui l'a écrite ; absent :
écrite par le serveur) et `refs` (`incidentId?`, `configRevision?`,
`softwareVersion?`, `storageId?` d'une pièce jointe). Une entrée n'est jamais
modifiée ni supprimée. Index `by_machine_and_at` (la ligne du temps),
`by_machine_and_kind_and_at` (les dernières mises à jour logicielles),
`by_incident_and_kind` (les interventions d'un incident, pour la règle du
défaut variateur), `by_storage` (une pièce jointe ne sert qu'une fois) et
`by_organization`.

`kind` vaut :

| Valeur | Écrite par |
|---|---|
| `intervention`, `calibration`, `part_replaced` | un admin Anheart, à la main (`machineLogbook.addEntry`) |
| `note` | un admin Anheart, ou un admin d'organisation de la machine |
| `incident` | le serveur : un incident ouvert (`openIncident`), rouvert (`join`, un incident clos qui devient `high`) ou clos (`incidents.close`), son id dans `refs.incidentId` |
| `validation_review` | le serveur : une revue ajoutée (`addValidationReview`, le compte rendu dans `refs.storageId`, la version dans `refs.softwareVersion`) ou un niveau abaissé (`lowerValidationLevel`) |
| `drive_parameter_change` | le serveur : une fiche variateur jointe (`attachDriveParameterSheet`, la fiche dans `refs.storageId`) |
| `commissioning` | le serveur : une mise en service enregistrée (`machineCommissioning.record`, ANH-115), `mise en service conforme, fiche variateur v3` ou `mise en service non conforme : 2 écart(s), fiche variateur v3`, chaque écart dans `details`, la version de la console dans `refs.softwareVersion`. Jamais un nom |
| `software_update` | le serveur : un heartbeat qui annonce une autre version que la précédente (`recordHeartbeat`, `writeSoftwareUpdate`, la nouvelle dans `refs.softwareVersion`). Une version absente ne compte pas ; une entrée qui dit déjà cette version n'est pas réécrite, et une console qui passe et repasse entre deux versions n'en écrit qu'une par sens, puis plus rien : elle ne pousse pas les vraies entrées hors des 500 que la liste montre |
| `config_change` | le serveur : une révision de configuration que la machine dit appliquée (`machineConfigs.recordApplied`, ANH-141), `configuration révision 3 appliquée`, la révision dans `refs.configRevision`. Une révision redite appliquée n'en écrit pas une seconde ; une révision que la machine refuse n'en écrit aucune (son refus reste dans l'audit, `machine_config.refused`) |

Les lignes du serveur nomment des règles, des codes, des niveaux et des
versions, jamais une personne : `incident drive_fault OCF ouvert (high)`,
`revue de validation : niveau bench`, `logiciel pi-0.1.0 -> pi-0.2.0`.

**La règle du défaut variateur (EX-4).** Après un incident `drive_fault` dont
le code LFT est `manual_reset_only` dans
[`contracts/drive-faults.json`](../contracts/drive-faults.json) (la politique
de la console, `FaultSpec.resettable`, que ses tests épinglent sur ce
fichier), ou qu'il ne connaît pas (un défaut illisible, `rule` =
`drive_fault`), les séances programmées de la machine restent fermées tant que
l'incident n'est pas clos **et** qu'aucune entrée `intervention` ne le nomme,
écrite depuis sa dernière ouverture : son ouverture, ou sa dernière
réouverture (`reopenedAt`). L'heure d'écriture est celle du serveur
(`_creationTime`), jamais la date que l'admin donne à l'entrée : une
intervention datée d'avant la panne ne lève rien. L'incident porte
`interventionDue` comme la règle le juge (`refreshInterventionDue`, appelé à
son ouverture, à chaque jonction, à sa clôture et à chaque intervention qui le
nomme : vrai, ou faux une fois résolu). `driveInterventionsDue` lit, par
l'index `by_machine_and_kind_and_intervention_due`, les défauts marqués vrais
et ceux qui ne portent pas encore le champ (écrits avant ANH-149), qu'il juge
lui même par la règle entière : les défauts résolus d'une machine ne sont
jamais relus, et la lecture est juste que le rattrapage ait été lancé ou non.

**Rattrapage, obligatoire au déploiement.** `machineLogbook.backfillInterventionDue`
(interne) pose le champ sur les défauts écrits avant ANH-149, 200 incidents par
lot, le lot suivant programmé jusqu'au bout de la table ; relancé, il juge de
même. La lecture est juste sans lui, mais d'ici là chaque lancement, poll,
départ et passage de la tâche relit tous les anciens défauts variateur de la
machine, ce qui peut atteindre la limite de lecture de Convex sur une machine
qui en a des milliers. À lancer juste après le déploiement de Convex
([deploiement.md](deploiement.md#3-déployer-convex)), et **après tout
changement de [`contracts/drive-faults.json`](../contracts/drive-faults.json)** :
un code passé à `manual_reset_only` ne change pas d'eux mêmes les incidents
déjà jugés, qui gardent leur marque jusqu'à ce qu'on y touche.

**Effet du déploiement.** Toute machine qui a un défaut variateur `manual_reset_only` enregistré avant ANH-149, même clos, a ses lancements automatiques fermés dès ce déploiement, jusqu'à ce qu'un admin Anheart écrive dans le carnet une intervention qui le nomme : aucune intervention ne peut dater d'avant le carnet. Une fois l'image du Pi 1.16 installée, sa console refuse aussi tout départ avec une personne à bord, séance manuelle occupée comprise, jusqu'à cette intervention. Une séance de banc reste possible. Un défaut que la console réarme (`console_reset`) ne demande
rien de plus que ce que demande déjà son incident. Une séance de banc reste
possible : c'est ainsi que la machine est essayée après l'intervention.

Ce que la règle ferme aujourd'hui, et ce qu'elle ne ferme pas encore :

| Chemin | Fermé | Comment |
|---|---|---|
| Lancement automatique depuis le site | oui | `launchAutoSession` refuse `drive_intervention_required` |
| Offre du poll d'un lancement déjà en attente | oui | `armingRefusal` : le poll ne l'offre plus |
| Départ confirmé par la machine (`training/start`) | oui | `armingRefusal` : 409 `drive_intervention_required` (contrat 1.16) ; une console antérieure ne connaît pas ce code : elle n'arme pas et n'envoie pas de fin |
| Tâche qui échoue les lancements en attente | oui | `armingRefusal` : le lancement est échoué |
| Programme lancé à la console | oui, plus strict : toute séance occupée | depuis le contrat 1.16, le poll porte `drive_interventions_due`, le nombre de ces défauts (`machineLogbook.interventionsDueCount`). Le pré-vol de la console 1.16 (contrôle `drive_interventions`) refuse tout départ avec une personne à bord tant qu'il n'est pas nul : un programme, une séance manuelle occupée, un lancement du site avant sa confirmation ; il n'avertit qu'au banc. Plus strict que le serveur, qui ne ferme que les séances programmées : un variateur qui demande un réarmement manuel est inspecté avant que quelqu'un monte. Seul un compte lu le change, et le dernier est gardé sur le disque de la console, redémarrage compris ; jamais lu, le contrôle est orange et ne bloque pas ([raspberry-pi.md](raspberry-pi.md#le-pré-vol-anh-142)) |

### `incidents` : registre des incidents (ANH-145)

Une ligne par événement de sécurité qui demande une revue humaine, ouverte
par le serveur là où il l'apprend (`convex/lib/incidents.ts`), jamais par un
client : `organizationId` (celle de la machine), `machineId`, `sessionId?`,
`kind`, `rule`, `t`, `severity`, `occupied`, `status`, `openedAt` (horloge du
serveur), puis `analyzedBy?`, `analysis?` (la cause), `action?`, `closedBy?`,
`closedAt?`, `recordId?` (le fichier refusé d'un `record_rejected`),
`reopenedAt?` (la dernière réouverture d'un incident clos, ANH-149) et
`interventionDue?` (sur un `drive_fault` : vrai tant qu'il ferme les séances
programmées, faux une fois jugé autrement ; absent sur les autres types et sur
un défaut écrit avant ANH-149, [règle du carnet](#machine_logbook--carnet-de-bord-des-machines-anh-149)). Index
`by_machine_and_status_and_severity` (le blocage ne lit que les incidents
`high` ouverts ou analysés ; il remplace `by_machine_and_status` du ticket,
qui en est le préfixe), `by_machine` (la liste d'un gestionnaire, du plus
récent au plus ancien, quel que soit le statut), `by_organization` (la liste
d'un admin d'organisation), `by_session` (`sessionId`, `rule`, `t` :
l'unicité) et `by_machine_and_kind_and_intervention_due` (les défauts
variateur d'une machine qui ferment ses séances programmées, et ceux jamais
jugés).

| `kind` | Ouvert par | `rule` | `t` |
|---|---|---|---|
| `safety_verdict` | `training.storeEvents` : un événement `verdict` d'action `QUICK_STOP` ou `GO_SILENT`, ou d'une action que ce serveur ne sait pas lire, **même si la séance continue** ; `training.endTrainingSession` : une fin `safety_verdict` | la règle (`hr_critical`), lue dans `<règle> (<ACTION>): …` ; `unknown` si le texte n'a pas cette forme | celui de l'événement ; pour la fin, celui de son verdict (ci-dessous) |
| `emergency_stop` | un verdict `operator_estop`, `drive_precommanded` ou `enable_unconfirmed` (ceux qui finissent la séance en `emergency_stop`), ou une fin `emergency_stop` | la règle du verdict | celui du verdict |
| `tick_exception` | un verdict `tick_exception` (`GO_SILENT`), ou une fin `tick_exception` | `tick_exception` | celui du verdict |
| `drive_fault` | un événement `drive_fault` autre que `cleared` ; son verdict `drive_fault` (`RAMP_DOWN`) et la fin `safety_verdict` qui le suit s'y joignent | le mnémonique (`OHF`), `drive_fault` s'il est illisible | celui de l'événement |
| `preflight_repeated_failure` | `training.endTrainingSession` : la **troisième** fin de suite, sur la machine, d'un lancement refusé par le pré-vol de la console ; la quatrième n'en ouvre pas d'autre | `preflight` | la fin de la troisième |
| `record_rejected` | `recordStorage` : l'enregistrement de la séance passe `rejected` | le code du refus du fichier (`sha256_mismatch`, `size_mismatch`, `invalid_manifest`) | la fin de la séance sur l'axe de la machine (`machineEndOf`), là où sont ses événements |
| `manual` | aucune fonction encore : le type est réservé à une déclaration à la main | | |

**Un événement physique, un incident.** La console écrit le verdict qu'elle
verrouille, puis termine la séance pour lui (`_begin_ending` de
`raspberry-pi/src/training/runtime.py`) : un arrêt d'urgence est le verdict
`operator_estop` puis la fin `emergency_stop` ; une exception du tic, le
verdict `tick_exception` puis la fin de ce nom ; un défaut du variateur,
l'événement `drive_fault`, le verdict `drive_fault` (`RAMP_DOWN`) puis la fin
`safety_verdict`. Chacun ne fait qu'un incident, du type de son verdict
(`kindOfVerdict`), dans n'importe quel ordre d'arrivée :

- une fin cherche, parmi les 500 derniers événements de la séance, le plus
  ancien verdict d'arrêt (`RAMP_DOWN` ou plus) qui donne cette fin, et se
  joint à son incident (ou à celui du défaut, pour le verdict `drive_fault`) ;
  elle l'ouvre s'il n'existe pas encore (un verdict `RAMP_DOWN` n'en ouvre pas
  seul) ;
- une fin qui ne trouve pas son verdict se joint à l'incident déjà ouvert de
  la séance qui donne cette fin (un défaut dont le verdict est en retard),
  sans en changer la gravité ; sinon elle en ouvre un à son nom (`rule` égal
  au `kind`, un incident « d'attente »), au niveau que la fin implique :
  `QUICK_STOP` pour un arrêt d'urgence, `GO_SILENT` pour une exception du
  tic, et pour une fin `safety_verdict` une action inconnue, donc `high`
  même au banc, puisque l'arrêt a pu être un `GO_SILENT` ;
- un verdict d'arrêt (`RAMP_DOWN` ou plus) ou un défaut qui arrive après sa
  fin se joint à l'incident d'attente de la même fin, qui prend alors sa
  règle, son type et son instant, et **la gravité de ce qui a été observé**
  au lieu de celle que la fin supposait : une fin `safety_verdict` au banc,
  `high` tant que son verdict manque, devient `medium` quand arrive un
  `QUICK_STOP`, et ne retient plus les séances programmées ;
- toute autre jonction garde la gravité la plus haute : un niveau observé
  n'est jamais abaissé ; elle prévient les admins Anheart si elle la fait
  passer à `high` ;
- un incident d'attente déjà clos par un admin est rejoint quand même par son
  verdict tardif, qui y est noté (règle, instant, gravité observée) : il reste
  clos, sauf si sa gravité observée est `high` et que celle qu'il avait ne
  l'était pas, auquel cas il est rouvert (`open`, clôture effacée, cause et
  action gardées) et les admins Anheart en sont prévenus ;
- un incident précis déjà clos n'est rejoint que par le même `(sessionId,
  rule, t)` : une observation nouvelle de la même séance en ouvre un autre,
  qui sera revu.

Deux arrêts distincts d'une même séance (un `hr_drop` qui la termine, puis un
arrêt d'urgence pendant la descente) restent deux incidents. **Un incident
par `(sessionId, rule, t)`** : un événement renvoyé (même rang ou autre rang
au même instant) n'en ouvre pas un second. Une fin déjà reçue ne change rien
(`endTrainingSession` est idempotente). Seuls les événements stockés par
l'appel comptent. Un défaut du variateur que seul le heartbeat annonce, hors
de tout événement de séance, n'ouvre pas d'incident (l'alerte `drive_fault`
reste).

**Trois refus de pré-vol de suite.** Le serveur reconnaît un refus du pré-vol
de la console à la raison de fin de séance qui commence par
`preflight_refusal_prefix` (`refusee par la machine : pre-vol :`), épinglé
dans [l'entrée `incidents` du contrat](../contracts/machine-api.json), comme
les trois fins qui ouvrent un incident (`stop_ends` : `emergency_stop`,
`safety_verdict`, `tick_exception`, lues par Convex dans `STOP_ENDS`) : Convex
le lit dans ce fichier (`PREFLIGHT_REFUSAL`), et un test de la console vérifie
que la raison qu'elle envoie commence ainsi. Ne comptent que les lancements
venus du site : un départ décidé à la console et refusé par son pré-vol n'est
jamais envoyé. Le compte est celui des trois séances les plus récentes de la
machine (par date de lancement) : toute autre séance de la machine (démarrée,
annulée, refusée pour une autre raison, refusée par le serveur à l'armement)
le remet à zéro, et l'incident s'ouvre à la troisième exactement.

**Gravité** (EX-3, `severityOf`) : `high` pour un `tick_exception`, pour un
niveau `GO_SILENT` (ou une action inconnue, côté sûr), et avec une personne
à bord pour un niveau `RAMP_DOWN` ou plus ; sinon `medium` pour un défaut du
variateur ou un verdict (au banc), et `low` pour le reste. Le niveau est
l'action du verdict, `RAMP_DOWN` pour un défaut du variateur (le verdict du
superviseur sur un défaut), celui qu'implique la fin quand son verdict manque
(ci-dessus), aucun pour le pré-vol et l'enregistrement. Un arrêt d'urgence au
banc est donc `low`, une exception du tic toujours `high`. `occupied` est
`personOnBoard` de la séance (`convex/lib/machineRegistry.ts`) : séance
automatique, ou manuelle notée `Occupancy: occupied`, jamais une séance de
banc lestée.

**Statuts.** `open` à l'ouverture ; `analyzed` quand une personne de la
machine a écrit la cause et l'action ; `closed` quand l'admin Anheart l'a
clos, avec sa cause et son action. `analyzedBy` est toujours l'auteur de la
cause et de l'action telles qu'elles sont : l'analyste quand l'admin clôt sur
son texte, l'admin quand il l'écrit ou le change en clôturant. **Tant qu'un
incident `high` de la machine est `open` ou `analyzed`, aucune séance
programmée n'y est lancée ni armée** ([§4](#4-fonctions-de-trainingts)) ; une
séance de banc reste possible. Le compte (`openHighIncidents`) ne lit que ces
incidents, `HIGH_COUNT_LIMIT` (100) au plus par statut. Chaque incident `high`
ouvert est une alerte `incident_high` aux admins Anheart
([§5](#notificationsts-alertes-aux-gestionnaires-anh-90)).

### Deux horloges

Un Raspberry Pi n'a pas d'horloge sauvegardée. Démarré sans réseau, il date ce
qu'il mesure d'une heure fausse, et son horloge est corrigée d'un coup quand
le réseau revient. C'est un cas ordinaire.

Ce que Convex en fait dépend d'**une** chose : la machine dit-elle depuis
combien de temps sa séance a commencé (`sessionAgeMs`, compté sur son horloge
monotone, envoyé avec `training/local` ou, pour un lancement du site, avec
`training/start` et la date de début `startedAt`) ?

**La console de ce dépôt le dit** depuis qu'elle relit ses enregistrements
pour les envoyer : pour toute séance en cours, et pour toute séance qu'elle
envoie après coup tant que le système du Pi n'a pas redémarré entre-temps
([raspberry-pi.md](raspberry-pi.md#85-les-dates)). Une console d'une version
antérieure ne le dit pas, quel que soit le contrat qu'elle annonce.

#### Une console qui ne dit pas son âge (version antérieure)

Convex se comporte comme avant l'arrivée de `sessionAgeMs`, à une exception
près : un point envoyé deux fois n'est stocké qu'une fois.

- Une séance démarrée à la machine est datée comme la machine l'a écrit
  (`startedAt`), une fin aussi. Une séance lancée du site commence à la
  réception de la confirmation.
- Chaque point porte l'heure murale de la machine à l'instant de sa mesure.
  Il est stocké tel quel, **sans borne** : aucune date n'est refusée, y
  compris après une correction de l'horloge de la machine en cours de séance,
  vers l'avant ou vers l'arrière.
- Les lectures servent ces dates telles quelles : c'est l'heure murale de la
  machine qui dit quand un point a été mesuré. Si elle est juste, un point
  envoyé en retard porte une date de mesure ancienne et le site ne le montre
  pas comme actuel. Si elle est fausse, le verdict du site l'est d'autant :
  en retard de 20 s ou plus, ou en avance de plus de 5 s, la machine n'est
  jamais montrée en direct (sens sûr), et une séance datée de 1970 s'affiche
  en 1970 ; **en avance de X, un point envoyé en retard peut être lu comme
  actuel jusqu'à 20 s + X après sa mesure**. Ce dernier cas, le seul dans le
  sens dangereux, existait avant et reste entier pour une telle console
  ([tableau-de-bord.md §6](tableau-de-bord.md#fraîcheur-recalculée-à-lhorloge)).
- `machineStartedAt` reste absent : la séance n'a pas d'axe machine.

#### Une console qui dit son âge

- **La machine date ses mesures sur son propre axe.** Le `t` d'un point ou
  d'un événement est le début de la séance tel que la machine l'a daté, plus
  le temps écoulé depuis sur son horloge monotone : une seule lecture de son
  heure murale, au début. Ce début est gardé dans `sessions.machineStartedAt`.
- **Le serveur date la séance.** `sessions.startedAt` est `sessionAgeMs` avant
  la réception de la déclaration. L'heure murale de la machine n'est pas lue.
- **Le décalage entre les deux** (`startedAt - machineStartedAt`) place toute
  date de la machine sur l'horloge du serveur : le `t` servi par
  `getSessionTelemetry` (et son `sinceT`), `lastMeasuredAt`, et `endedAt`
  (jamais avant `startedAt`). Une séance d'une machine datée de 1970 s'affiche
  à la date du serveur ; ses mesures en direct se lisent comme mesurées
  maintenant, et celles qu'elle envoie en retard comme mesurées quand elles
  l'ont été.
- **Une borne de cohérence**, lue sur l'axe de la machine : un point ou un
  événement est écrit si son `t` est entre une minute avant
  `machineStartedAt` et une minute après la fin (`SESSION_WINDOW_MARGIN_MS`) ;
  pas de borne haute tant que la séance n'est pas finie. Hors de ces bornes il
  est compté `rejected`. Comme `t` ne dépend que du début et du temps écoulé,
  une correction de l'horloge de la machine en cours de séance ne déplace
  aucun point : aucun n'est perdu pour cette raison.

Un âge n'est pas lu, et la séance est alors traitée comme celle d'une console
qui n'en dit pas, quand il est négatif, quand il placerait le début avant le
1er janvier 2024 (`EARLIEST_SESSION_START_MS`), ou, pour un lancement du site,
avant le lancement lui-même ou sans la date de début. Une séance est datée
**une fois**, à sa première déclaration : la déclarer de nouveau ne la redate
pas.

#### Ce qu'un âge faux peut faire, et ce qui le borne

L'âge vient de la machine. Un âge trop petit (0 pour une séance d'il y a une
heure) fait lire ses mesures comme plus récentes qu'elles ne sont. Pour une
console qui dit son âge, c'est la seule façon de faire lire comme actuelles
des données anciennes : son heure murale ne date plus rien, et le cas « en
avance de X » d'une console qui ne le dit pas n'existe plus pour elle. Convex
ne peut pas fermer cette façon-là contre une machine qui ment.

Un âge honnête, lui, est exact au délai d'acheminement de la déclaration
près : la console le calcule à l'envoi, le serveur le lit à la réception, et
toute mesure de la séance est lue plus récente de ce délai. C'est d'ordinaire
une fraction de seconde. La console n'attend pas une réponse plus de 3 s, mais
une requête que le serveur traiterait plus tard daterait la séance d'autant,
et la séance n'est datée qu'une fois : rien ne borne ce délai côté serveur.

Ce qui borne un âge faux :

- la machine est authentifiée par sa clé et n'écrit que dans ses propres
  séances : l'effet se limite à l'affichage de ses propres mesures ;
- le site ne montre jamais comme actuel un point daté de plus de 5 s **après**
  sa propre réception (`FUTURE_TOLERANCE_MS`). Un âge faux ne peut donc pas
  faire lire une mesure comme plus récente que l'instant où elle a été reçue ;
- le serveur refuse à bas coût l'âge que contredit ce qu'il sait déjà : pour
  un lancement du site, il connaît la date du lancement, et un âge qui ferait
  commencer la séance avant n'est pas lu. Pour une séance déjà déclarée, un
  second âge n'est pas lu du tout. Il ne sait rien d'autre d'une séance
  démarrée à la machine avant qu'elle la déclare : il ne peut pas borner
  davantage.

Rien n'est fait, côté serveur, pour refuser un point dont la date placée sur
son horloge serait postérieure à sa réception : ce serait perdre une mesure
pour une erreur d'âge, et le site écarte déjà ce cas de l'affichage.

### Historique de l'ancien mode d'enregistrement ECG (lecture seule)

| Table | Contenu |
|---|---|
| `ecg_data` | Lots d'ECG **déjà traité** sur le Pi (`values` en mV à `sampleRate` Hz) et métriques par canal (`heartRate`, `hrv`, `quality`…), écrits autrefois par l'enregistreur. **Plus aucune fonction n'y écrit.** Les lectures de `ecgData.ts` restent pour consulter l'existant. La console locale n'a jamais envoyé ces lots. |
| `session_summaries` | Résumé calculé autrefois à la fin d'une séance d'enregistrement (FC moyenne/min/max, HRV, ECG sous-échantillonné). **Plus rien n'en calcule ni n'en écrit** ; `getSummary` et `getSummaryWithEcg` lisent l'existant. Le résumé d'une séance d'entraînement est dans `session_summaries_v2` (ANH-89). |

### `machine_heartbeats`

Historique des heartbeats (`timestamp`, `batteryLevel`, `wifiStrength`,
`activeSessionId`). Les lignes de plus de 24 heures sont supprimées par lots
de 100 à chaque heartbeat de la machine et par la tâche quotidienne à 03:17 UTC.

### Santé machine (ANH-148)

Le heartbeat accepte un objet `health` optionnel. Chaque mesure absente du Pi
est `null`, jamais zéro par défaut : `cpu_temp_c`, `cpu_load_1m`, `mem_used_pct`,
`disk_free_mb` (MiB sur le volume des enregistrements), `uptime_s`,
`clock_offset_s` (erreur estimée du service d'heure), `link_rtt_ms` (dernier
heartbeat réussi), `bitalino_battery_pct`, `drive_thermal_state`,
`records_pending`, `incidents_open_high`. Les champs `bitalino_link` et
`drive_link` valent `up`, `down` ou `null`; `record_degraded` et `restart_loop`
sont booléens ou `null`. `preflight_last` vaut `ok`, `warn`, `block` ou `null`.
`counters` contient `rotation_hours`, `sessions_total`, `sessions_failed` et
`drive_faults_by_code` (au plus 128 codes), chacun nullable.

Depuis le contrat 1.14 (ANH-92, ANH-148, [entrée `health_state`](../contracts/machine-api.json)),
quatre champs de plus, chacun facultatif et nullable : `sto_state` (`ready`,
`open`, `unknown`, `not_configured` ou `bridged`, la chaîne STO telle que le
dernier tic l'a lue), `sto_source` (`none`, `sim_ready`, `sim_open`,
`drive_input` ou `bridged_declared`), `clock_trusted` (un service de temps
tient l'horloge murale) et `clock_max_error_s` (l'erreur qu'il garantit). Une
console antérieure n'en envoie aucun ; une console 1.14 ne les envoie qu'à un
serveur dont le dernier heartbeat a annoncé 1.14 ou plus, puisqu'un serveur
antérieur refuse un champ inconnu. Ils sont gardés dans `machines.health`,
la carte de santé affiche les quatre, et la période de cinq minutes de
l'historique les garde dans son dernier rapport (`last`, le rapport entier),
pas dans son minimum ni son maximum ; rien ne décide sur eux. Une console
1.14 qui reçoit un 400 à un heartbeat qui les portait oublie la version
annoncée (un serveur revenu à 1.13) : le suivant part sans eux, et sa réponse
redit la version.

Un objet mal formé refuse tout le heartbeat (400). `machines.health` et
`healthUpdatedAt` portent le dernier rapport; un ancien client omettant health
efface ces deux champs. `machine_health_history` garde des périodes de cinq
minutes avec minimum, maximum et dernier rapport, pendant 90 jours. Sa purge
quotidienne poursuit les lots pleins par une mutation planifiée. Aucune purge
de `training_telemetry` n'est activée sans politique de conservation distincte.

`machineHealth.get` applique les droits d'accès à la machine et renvoie le
rapport et les dernières 24 heures. La carte indique les valeurs anciennes
après 30 secondes; les seuils d'avertissement sont CPU > 70 °C, disque < 1 Gio,
écart d'heure absolu > 5 s et batterie < 30 %.

### `notifications` et `notification_settings` : alertes aux gestionnaires (ANH-90)

`notifications` : une ligne par destinataire et par alerte, écrite par le
serveur seul ([§5](#notificationsts-alertes-aux-gestionnaires-anh-90)).
`organizationId` (celle de la machine, obligatoire), `userId` (le
destinataire), `type` (`machine_offline`, `session_failed`, `drive_fault`,
`safety_verdict`, `incident_high`), `machineId`, `sessionId?`, `detail?`, `count`,
`createdAt`, `updatedAt`, `read`, `email?` (état d'envoi sur cette ligne :
`status` = `pending`, `sent` ou `failed`, `attempts`, `queuedAt`, `updatedAt`,
`resendId?`, `failureCode?`, `type?` qui garde le type de création de l'alerte).
`emailId?` reste un champ ancien compatible avec les déploiements existants,
sans nouvelle écriture. `detail` est un **code envoyé par la machine**, jamais une phrase :
le mnémonique du défaut du variateur (`OHF`) ou l'action exigée par un
verdict (`RAMP_DOWN`). Aucune ligne ne contient de fréquence cardiaque, de
nom de passager ni de raison de fin de séance : la raison reste sur la
séance, et la liste ne la lit qu'au moment de l'afficher, à qui peut lire la
séance. Index `by_user_and_organization_and_updated` (la liste),
`by_user_and_organization_and_read` (le nombre de non lues),
`by_user_and_organization_and_machine_and_updated` (liste des seules machines
liées au gestionnaire ; alertes changées dans la borne d'un défaut sans
séance) et `by_user_and_organization_and_machine_and_read_and_session` (non
lues des seules machines liées au gestionnaire, avant la coupe, par ses
quatre premiers champs ; regroupement : les non lues d'une séance, ou sans
séance, `FOLD_SCAN` = 50 au plus par lecture), `by_user` (suppression d'un
compte) et `by_updated` (purge à 90 jours).

`notification_settings` : une ligne par compte, `email` (un booléen
facultatif par type : l'alerte part aussi par e-mail), `updatedAt`. Un type
non choisi prend sa valeur par défaut : oui pour `session_failed`,
`drive_fault` et `safety_verdict`, non pour `machine_offline` (une machine
éteinte chaque soir en enverrait un chaque soir) et pour `incident_high`
(les alertes par e-mail sont coupées en production, ANH-145 n'en ajoute
aucune). Index `by_user`.

Une alerte `incident_high` (ANH-145) est écrite dans l'organisation Anheart,
pas dans celle de la machine : elle va aux admins Anheart, qui la lisent
dans leur organisation.

---

## 3. Règles d'autorisation

### Invitations et identité du patient

`users.createPatient` est une action : elle prépare une fiche et une invitation
privée, puis appelle Clerk avec le rôle `org:patient`. Elle annonce l'envoi
seulement après confirmation de Clerk. Un échec garde la préparation pour une
reprise sans seconde fiche. L'appartenance et les liens gestionnaires restent
inactifs jusqu'à l'acceptation.

Le webhook vérifie auprès de l'API Clerk les adresses vérifiées du compte avant
de relier une fiche pré-créée dans l'organisation. Une adresse présente dans
une autre organisation peut recevoir une invitation sans révéler son nom,
son rôle ni son identifiant Convex ; son compte existant est réutilisé après
acceptation. Les champs communs ne sont pas remplacés par ceux de l'invitation.
Plusieurs anciennes fiches ne produisent pas de refus distinct à l'invitation :
la préparation reste sans fiche attribuée. L'acceptation peut sélectionner un
compte déjà relié à l'identifiant Clerk vérifié ; sinon le conflit exige une
réconciliation humaine. Aucune fusion de dossiers ni réattribution de séances
n'est automatique.
`user.deleted` conserve la fiche et rend ses appartenances inactives ; un
événement ancien ne réactive pas ce compte. L'accueil ne crée plus de fiche.

### D'où viennent l'organisation et le rôle d'un appel

Chaque appel se fait **dans une organisation, avec un rôle**. Les deux viennent
de l'identité vérifiée (`ctx.auth.getUserIdentity()`), c'est-à-dire des
revendications `org_id` et `org_role` du modèle JWT `convex` de Clerk, et de
lignes que seul le serveur écrit. **Jamais d'un argument, jamais d'un champ
qu'un utilisateur peut modifier.** `users.role` et `users.organizationId` ne
sont pas lus pour autoriser l'appelant quand le jeton porte une organisation.

| Revendication `org_role` | Rôle tenu dans l'organisation | Rôle de l'appel |
|---|---|---|
| `org:admin` dans l'organisation Anheart | `admin` | **`admin`** : admin Anheart, toutes les organisations |
| `org:admin` dans une autre organisation | `admin` | **`org_admin`** : admin de cette organisation seulement |
| `org:gestionnaire` | `gestionnaire` | `gestionnaire` |
| `org:patient` | `user` | `user` |

L'**organisation Anheart** est celle dont l'identifiant Clerk est dans la
variable d'environnement `ANHEART_ORG_ID` du déploiement Convex. Elle seule
donne le rôle `admin`. Dans le code, `admin` désigne donc toujours l'admin
Anheart : une règle écrite pour `admin` n'ouvre jamais une autre organisation à
un admin d'organisation.

Un appel que le serveur ne sait pas placer dans une organisation est **refusé**,
avec un code stable (`ConvexError`, transmis au navigateur, traduit par le site,
voir [Codes d'erreur](#codes-derreur-des-fonctions-du-site-anh-194-et-anh-90)) :

| Situation | Code |
|---|---|
| `org_id` absent, `null` ou vide alors que `ANHEART_ORG_ID` est définie | `no_active_organization` |
| `org_id` inconnu du miroir `organizations` | `organization_not_synchronized` |
| `org_role` absent ou autre que les trois rôles ci-dessus | `unknown_organization_role` |
| `org_id` qui n'est pas une chaîne | `malformed_organization_claim` |
| Compte sans organisation ni appartenance active (transition) | `no_organization` |

`users.getCurrentUser` ne lève pas dans ces cas : il renvoie le compte avec
`organization: null` et `role: "user"`, pour que le site sache quoi afficher.
Son champ `organizationAccess` porte le même code que le tableau, ou `granted`
quand l'organisation est acceptée (ANH-90 : le code levé et le champ sont la
même valeur, une seule liste dans `convex/lib/auth.ts`). Le
site dit au visiteur pourquoi il ne voit rien et lui propose de choisir une
organisation ([tableau-de-bord.md §2](tableau-de-bord.md#2-rôles-et-accès)).

Quand le jeton nomme une organisation connue, **le jeton seul décide** pour
l'appelant : son appartenance dans le miroir `memberships` n'est pas consultée,
qu'elle soit absente ou inactive. Un retrait fait dans Clerk prend donc effet
à l'expiration du jeton en cours, pas avant. Le miroir sert à qualifier les
**autres** comptes (qui est membre, avec quel rôle) et, pendant la transition,
l'appelant sans jeton d'organisation.

### Transition : jeton sans organisation

Tant que Clerk Organizations n'est pas configuré, les jetons ne portent aucune
revendication d'organisation. La règle est la suivante.

- **`ANHEART_ORG_ID` non définie** (déploiement pas encore configuré) : un jeton
  sans `org_id` agit dans l'**organisation principale du compte**
  (`users.organizationId`, écrite par la migration) avec le rôle de son
  **appartenance active** (`memberships`). Les deux sont écrits par le serveur
  seul. L'admin de l'organisation par défaut « Anheart » créée par la migration
  est alors l'admin Anheart. Sans organisation ou sans appartenance active,
  l'appel est refusé. Le déploiement mono-organisation se comporte donc comme
  avant, **une fois la migration passée** ; avant, toute fonction liée à une
  organisation refuse.
- **`ANHEART_ORG_ID` définie** : un jeton sans `org_id` est refusé. Le miroir
  n'est plus jamais utilisé à la place du jeton.

Ce choix (accepter le miroir tant que la variable n'est pas définie) est une
**décision du responsable produit** ; l'alternative est de refuser tout jeton
sans organisation dès le déploiement, ce qui impose de configurer Clerk avant.

### Les règles

Fonctions de `convex/lib/auth.ts`. Chaque règle répond pour **une**
organisation : une ressource d'une autre organisation est refusée comme une
ressource qui n'existe pas.

| Fonction | Vraie si |
|---|---|
| `requireAuth` | Un jeton Clerk valide est présent (sinon le code `not_authenticated`). |
| `getCurrentUserOrThrow` | Une ligne `users` existe pour ce `clerkId` et n'a pas été supprimée dans Clerk (sinon le code `account_not_registered`), et l'appel a une organisation acceptée (sinon un code du tableau ci-dessus). Renvoie le compte avec le rôle et l'organisation **de l'appel**. Depuis ANH-90, ces deux refus sont des `ConvexError` : en production le site lit leur code et demande au visiteur de se reconnecter, au lieu d'une phrase générique avec une référence. |
| `requireRole(r)` | Le rôle de l'appel est dans `r` (sinon le code `not_authorized`). |
| `inScope(organisation)` | admin Anheart ; ou la ligne appartient à l'organisation de l'appelant. Une ligne sans organisation n'est dans le périmètre que de l'admin Anheart. |
| `canManageUser(cible)` | admin Anheart ; ou, si la cible est **membre actif de l'organisation de l'appelant** : admin de cette organisation, ou gestionnaire lié à la cible dans `user_gestionnaires` **dans cette organisation**. |
| `canAccessUser(cible)` | soi-même, ou `canManageUser`. |
| `canAccessMachine(m)` | admin Anheart ; ou, si la machine appartient à l'organisation de l'appelant : admin de cette organisation, ou gestionnaire lié à `m` dans `machine_gestionnaires`. **Un `user` n'a jamais accès par cette règle.** |
| `canManageMachine(m)` | Identique à `canAccessMachine`. |
| `canAccessSession(s)` | admin Anheart ; ou, si la séance appartient à l'organisation de l'appelant : son pratiquant, ou qui a accès à sa machine. |
| `requireGestionnaireAdmin(g)` | admin Anheart, ou admin de l'organisation de `g` ; et `g` tient le rôle `gestionnaire` dans l'organisation où la décision s'applique : celle de l'appelant, ou, pour l'admin Anheart, l'organisation principale de `g`. Sinon le code `gestionnaire_not_found` (compte inconnu, ou, pour un admin d'organisation, compte qui n'est pas membre actif de la sienne : même réponse) ou `not_a_gestionnaire`. Le rôle de l'appelant est vérifié avant toute lecture de `g`, et le rôle de `g` est lu dans son appartenance, pas dans le miroir `users.role`. Renvoie l'appelant, `g` et cette organisation. |

Ce que fait un **admin d'organisation** (`org_admin`) : dans son organisation,
il lit et gère toutes les machines, tous les membres et toutes les séances sans
avoir besoin d'un lien, et gère les liens gestionnaire. Restent réservés à
l'admin Anheart : créer une machine, restaurer ou voir une machine supprimée,
changer un rôle pendant la transition, et tout ce qui traverse les
organisations.

Règles propres aux séances d'entraînement (`convex/training.ts`) :

| Action | Qui |
|---|---|
| Voir la disponibilité et les programmes d'une machine | admin, gestionnaire de la machine, ou patient détenant le droit de lancement sur cette machine. |
| Lire ses mesures live | admin, gestionnaire de la machine, ou pratiquant de la séance live sur cette même machine. Un droit de lancement seul ne donne pas accès aux mesures d'un autre pratiquant. |
| **Accorder / retirer un droit de lancement** | admin, ou gestionnaire de la machine. Pour accorder, le gestionnaire doit **aussi** gérer le patient (`canAccessUser`). Seul un `user` **de l'organisation de la machine** peut recevoir le droit : admins et gestionnaires l'ont déjà. |
| **Lancer une séance auto** | un `user` pour **lui-même seulement**, s'il a le droit sur la machine ; un admin ou un gestionnaire de la machine, pour lui-même ou pour un patient qu'il gère. Le pratiquant doit être membre actif de l'organisation de la machine, et un droit de lancement ne vaut que dans cette organisation. |
| **Lancer une séance de banc lestée** (ANH-250) | un admin, ou un gestionnaire de la machine (`canAccessMachine`), dans l'organisation de la machine. Jamais un `user`, même avec un droit de lancement : la séance ne nomme aucun passager. |
| **Arrêter / annuler** | le pratiquant de la séance, ou un admin / gestionnaire de la machine. |
| Régler FC max et année de naissance | admin, ou gestionnaire du patient. **Jamais le patient lui-même.** |
| Lire la télémétrie et le détail d'une séance | le pratiquant, ou admin / gestionnaire de la machine. |
| **Lire et analyser un incident** (ANH-145) | qui a accès à sa machine (`canAccessMachine`) : l'admin Anheart, l'admin de l'organisation de la machine, un gestionnaire de la machine. Jamais un `user`. |
| **Clore un incident** (ANH-145) | l'admin Anheart seulement, avec la cause et l'action. Sa clôture est ce qui rouvre la machine aux séances programmées. |

Autres règles notables :

- `listLaunchableMachines` et `getMachineLive` gardent la disponibilité, les
  programmes et l'indicateur de péremption accessibles aux utilisateurs
  autorisés à lancer. Leur champ `live` vaut `null` si le demandeur n'a pas le
  droit de lire cette séance. Un identifiant de séance absent, invalide,
  supprimé ou appartenant à une autre machine ne débloque jamais ce champ pour
  un simple utilisateur. Les mesures live ne sortent jamais de l'organisation
  de la machine. Les tests `convex/trainingPrivacy.test.ts` passent par
  les vrais handlers et les tables Convex en mémoire, avec identités Clerk
  synthétiques, sur un déploiement mono-organisation après migration ; la
  matrice par organisation est décrite en [§10](#10-tests-automatisés).

- **Catalogue de programmes** (ANH-137) : seul l'admin Anheart écrit
  (créer, modifier un brouillon, joindre un rapport, valider, publier,
  retirer) ; un admin d'organisation, un gestionnaire ou un patient est
  refusé (`not_authorized`). Valider exige un admin Anheart qui n'a ni créé
  ni réécrit en dernier le brouillon. Tout autre compte, de toute
  organisation, lit les programmes publiés du catalogue, sans le rapport de
  simulation. Voir [`programmes.ts`](#programmests--catalogue-de-programmes-anh-137).
- **Créer une machine** : admin Anheart seulement, dans l'organisation qu'il
  désigne (`organizationId`, par défaut la sienne). C'est la seule fonction
  publique qui prend une organisation en argument.
- **Clés d'une machine** (ANH-165) : lister, créer, révoquer : admin Anheart,
  ou admin de l'organisation de la machine. Un gestionnaire, même de la
  machine, n'y a pas accès ([`machineKeys.ts`](#machinekeysts-clés-des-machines-anh-165)).
- **Rôles** : dès que `ANHEART_ORG_ID` est définie, un rôle est un miroir en
  lecture seule de Clerk et `users.updateUserRole` refuse (« Roles are managed
  in Clerk Organizations »). Avant, l'admin Anheart change le rôle d'un membre
  de son organisation (l'appartenance et son miroir `users.role`).
- **Premier passage d'un compte** (`users.getOrCreateUser`) : le compte rejoint
  l'organisation que nomme son jeton, **si le miroir la connaît déjà**, avec le
  rôle que porte le jeton, et son appartenance est écrite dans le miroir. Une
  organisation n'est jamais créée à partir d'un jeton. Sans organisation dans le jeton et
  tant que `ANHEART_ORG_ID` n'est pas définie, il rejoint l'organisation par
  défaut comme **`user`**. Sinon il est créé sans organisation.
  Une appartenance inactive n'est jamais réactivée par ce passage ; un miroir
  déjà reçu par webhook n'est pas réécrit depuis les revendications du jeton.
- **Compte partagé entre organisations** : les champs communs du dossier
  (nom, langue, FC maximale et année de naissance) ne peuvent être modifiés
  par le personnel pour un autre utilisateur que par l'admin Anheart tant que
  plusieurs appartenances actives existent. Le titulaire conserve la possibilité
  de modifier lui-même son nom et sa langue.
  Les gestionnaires conservent leurs droits habituels sur un compte qui n'a
  qu'une organisation active. Les données ne sont pas dupliquées par organisation.
- **Retour du passager après une séance** (ANH-146) : le donner ou le
  modifier, depuis le site, est réservé au passager de la séance, dans son
  organisation ; le lire suit `canAccessSession` ; l'exporter est réservé à
  l'admin Anheart (toutes organisations) et à l'admin d'organisation (la
  sienne). Voir [`sessionFeedback.ts`](#sessionfeedbackts-retour-du-passager-anh-146).
- **Demander l'arrêt de sa séance** : le passager peut le demander depuis une
  autre organisation active de son compte. Cette exception ne donne aucun accès
  supplémentaire aux mesures ou aux séances des autres personnes.
- **Premier admin** : avec Clerk Organizations, c'est le premier `org:admin` de
  l'organisation Anheart dans Clerk. Pendant la transition, il faut encore
  passer à la main `role` à `admin` dans le tableau de bord Convex, sur la
  ligne `memberships` du compte (et sur `users` pour l'affichage).
- **Retirer un compte** (`users.deleteUser`) : un admin d'organisation ou un
  gestionnaire retire le compte de **son** organisation seulement
  (appartenance, liens, droits de lancement et lignes d'opérateur de console
  de cette organisation, avec le haché de son code) ; le
  compte lui-même n'est supprimé que s'il n'appartient à aucune autre.
  L'admin Anheart le supprime partout.
- **E-mail déjà utilisé** (`users.createPatient`) : le message ne nomme le
  compte en conflit qu'à un appelant ayant le droit de le lire ; sinon il dit
  seulement « Email already in use ».
- **Lier un dossier patient à un compte Clerk** (`users.linkPatientToClerk`) :
  la liaison exige l'adresse **vérifiée** de l'appelant. Elle n'aboutit que si
  l'e-mail vérifié de l'identité (claims `email` et `email_verified`) est celui
  du dossier ; la comparaison ignore la casse des lettres ASCII seulement, et
  deux adresses qui diffèrent par un caractère non ASCII restent distinctes.
  L'argument `email` ne fait pas autorité. Sans e-mail vérifié la liaison est
  refusée, un dossier déjà lié n'est jamais relié, et la réponse ne distingue
  pas « aucun dossier » de « e-mail différent ». Quand le jeton nomme une
  organisation, seul un dossier **de cette organisation** est lié.
- **Routes machine et appartenance de la séance** : huit routes de
  `convex/http.ts` lisent ou modifient une séance désignée par son
  identifiant. Sous `/api/machine/`, ce sont `session/start`, `session/end`,
  `session/status`, `data`, `training/start`, `training/end`,
  `training/status` et `training/telemetry`. Chacune passe la machine
  authentifiée à sa fonction interne, qui vérifie d'abord que la séance
  appartient à cette machine. Pour ces huit routes, une séance d'une autre
  machine reçoit exactement la réponse d'une séance inconnue (statut, en-têtes
  et corps), quel que soit l'état de la séance, et ni la séance, ni sa machine,
  ni les mesures enregistrées ne changent ; `convex/httpRoutes.test.ts` compare
  les deux réponses pour chaque route.

---

## 4. Fonctions de `training.ts`

Toutes les erreurs des fonctions publiques de ce fichier sont des `ConvexError`
dont la donnée est un code de la table `convex/lib/errors.ts`, levé par
`refusal(code)` : elles arrivent intactes dans le navigateur, même en
production, et le site affiche leur traduction (`errors.<code>` dans
`messages/*.json`). Depuis ANH-90, plus aucune phrase : `convex/errors.test.ts`
analyse l'AST TypeScript et échoue si `training.ts` a un import nommé dont
le nom importé est `ConvexError`, depuis n'importe quel module, même sous
un alias ou comme type, ou accède à `ConvexError` via un import d'espace de
noms de `convex/values`. Il refuse toute construction ou appel d'`Error`,
`TypeError`, `RangeError`, `SyntaxError`, `ReferenceError`, `EvalError`,
`URIError` ou `AggregateError`, nus ou via `globalThis`, même entre parenthèses,
ainsi que les clauses `extends` de ces noms. Il refuse aussi toute construction
ou appel de l'identifiant `ConvexError` ou d'une propriété nommée `ConvexError`,
quel que soit l'objet ou l'import, avec un littéral ou une variable. Les
parenthèses ne cachent rien : autour du constructeur, de `globalThis`
(`(globalThis).Error`), de `ConvexError` (`new (ConvexError)(…)`) ou de
l'espace de noms (`(values).ConvexError`), elles sont retirées avant chaque
vérification (ANH-237). Chaque `throw`
suit une liste blanche : une fois les parenthèses retirées, son expression
doit être un appel direct de `refusal(...)` ou de `machineError(...)`, ou un
simple identifiant (`throw err`, pour propager une erreur). Les chaînes,
gabarits, concaténations, objets et autres appels sont donc refusés.
Les commentaires et les chaînes inertes ne comptent pas. Le contenu des
identifiants propagés n'est pas vérifié. Restent aussi hors portée, entre
autres, les constructions indirectes sans `throw` via des alias locaux
(`const E = Error`), une déstructuration d'espace de noms, `Reflect.construct`,
un import dynamique `import()` ou un accès calculé. Cette liste n'est pas
exhaustive. Les fonctions internes des routes machine refusent avec les codes
du contrat (`machineError`, voir plus bas).

### Paramètres médicaux de la version courante

`convex/training.ts` ne porte plus de constantes médicales. Il lit dans
`medical_parameters_versions` la version courante et utilise ses valeurs pour
les contrôles de lancement :

| Valeur du fichier signé | Usage dans Convex |
|---|---|
| `zone_ceiling_fraction` | Plafond de la zone haute, appliqué à la FC max retenue. |
| `min_rider_age` | Âge minimum d'un lancement auto distant. |
| `hr_max_formula` | Formule d'estimation de la FC max ; actuellement `tanaka`, arrondie comme sur le Pi. |

Sans version courante, le lancement à distance échoue fermé avec
`medical_parameters_unavailable`. Les règles de lecture et de validation
suivent `raspberry-pi/src/medical.py`, `raspberry-pi/src/local_config.py` et
`raspberry-pi/src/training/motion.py`. Les bornes d'entrée (FC max 100-220 bpm,
âge 10-100 ans) restent des limites de validation, pas des paramètres
médicaux modifiables. Les calculs partagés sont dans `lib/medicalParameters.ts` :
`estimateHrMax` et `zoneCeilingBpm`.

`LIVE_FRESH_MS` (90 000 ms) reste une constante technique de fraîcheur, définie
dans `lib/training.ts`, importée par `convex/training.ts`, par la tâche
`checkOfflineMachines` de `convex/machines.ts` et par le site, qui recalcule la
fraîcheur chaque seconde sur l'horloge du serveur
([tableau-de-bord.md §6](tableau-de-bord.md#fraîcheur-recalculée-à-lhorloge)).
`lib/training.ts` reste sans import `@/` ni code réservé au navigateur.

**Valeur utilisable.** Une FC max et une année de naissance sont des **entiers
finis** : des battements par minute et des années se comptent.
`setUserPhysiology` n'enregistre rien d'autre, et toute lecture d'un compte
applique la même règle : une valeur enregistrée qui n'est pas un entier fini
compte comme **non renseignée**. Les contrôles ci-dessous comparent donc
toujours des nombres. Pour les valeurs enregistrées avant ce contrôle, voir
[deploiement.md](deploiement.md#35-vérifier-la-physiologie-déjà-enregistrée).

**FC max retenue** (`effectiveHrMax`) : si une FC max mesurée est enregistrée,
c'est elle, à condition d'être un entier de 100 à 220 ; sinon rien (une valeur
mesurée inutilisable n'est pas remplacée par l'estimation). Sans FC max
mesurée, l'estimation de Tanaka `round(208 − 0,7 × âge)` avec
`âge = année courante − année de naissance`, pour un âge de 10 à 100 ans ;
sinon rien.

**Âge pour le contrôle** (`ageFrom`) : `année courante − année de naissance − 1`,
ou rien si l'année n'est pas renseignée ou n'est pas un entier fini. On suppose
l'anniversaire pas encore passé : l'âge n'est jamais surestimé.

**Refus de zone** (`zoneRefusal`), dans cet ordre :

1. `zoneHighBpm > floor(0,9 × FC max)` → le code `zone_above_ceiling` ;
2. `hardMaxBpm > FC max` → le code `hard_max_above_hr_max`.

Le code ne porte ni la zone ni la FC max (ANH-90) : la fenêtre de lancement
du site les affiche avant l'envoi, et le site traduit le code.

Chaque règle est écrite comme ce qui est accepté : un programme ne passe que si
sa valeur est connue comme inférieure ou égale à la limite. Une valeur qui
n'est pas un nombre, d'un côté ou de l'autre, donne donc un refus.

### Queries et mutations publiques

| Fonction | Type | Arguments | Autorisation | Effet / retour |
|---|---|---|---|---|
| `grantLaunchRight` | mutation | `machineId`, `userId` | admin ou gestionnaire de la machine **et** de l'utilisateur ; cible de rôle `user` | Insère le droit. Sans effet s'il existe déjà. Codes de refus : `machine_not_managed`, `machine_not_found`, `launch_right_patients_only`, `user_not_managed`. |
| `revokeLaunchRight` | mutation | `machineId`, `userId` | admin ou gestionnaire de la machine | Supprime le droit s'il existe. Code de refus : `machine_not_managed`. |
| `listLaunchRights` | query | `machineId` | admin ou gestionnaire de la machine (sinon `[]`) | `[{userId, name, email, hrMax (retenue ou null), grantedByName, createdAt}]`. |
| `setUserPhysiology` | mutation | `userId`, `hrMax?` (nombre ou `null` pour effacer), `birthYear?` (idem) | pas un `user` ; `canAccessUser` | Pour chaque valeur fournie : `null` l'efface ; sinon elle doit être un entier fini, puis dans ses bornes (FC max 100-220, âge 10-100 ans). Rien n'est écrit si l'une des deux est refusée. Codes de refus (ANH-90) : `not_authorized` (un `user`), `user_not_managed`, `invalid_hr_max` (pas un entier, ou hors bornes), `invalid_birth_year` (idem). |
| `listMachineProfiles` | query | `machineId` | voir la machine (règle entraînement) | Programmes triés par nom. |
| `listLaunchableMachines` | query | - | connecté | Machines où l'on peut lancer : admin Anheart = toutes ; dans l'organisation de l'appelant seulement : son admin = toutes, gestionnaire = les siennes, user = celles où il a le droit. Machines supprimées ou sans organisation exclues, même pour l'admin Anheart. Pour chacune : `status`, `lastHeartbeat`, `serverNow`, `programsEnabled`, `live`, `profiles`, `myHrMax`, `myFitnessValidUntil`, `myLaunchRefusal`, `medicalParametersVersion`, `medicalParametersStatus` et `medicalParametersReferenceVersion` (voir §2, `machines`). `myLaunchRefusal` donne `rider_not_fit`, `fitness_expired`, `consent_missing` ou `null` pour l'appelant dans l'organisation de cette machine. `myFitnessValidUntil` donne l'échéance de son aptitude valide ou `null` ; le site la rejuge avec l'heure serveur qui avance depuis `serverNow`. |
| `launchAutoSession` | mutation | `machineId`, `profileId`, `userId?`, `totalDurationS?`, `notes?` | voir §3 | Crée une séance `pending` (`kind: auto`, `origin: remote`), avec l'empreinte de la liste de la machine depuis 1.12 (`profilesDigest`). Retourne son id. Contrôles et codes de refus ci-dessous. |
| `launchBenchSession` | mutation | `machineId`, `ballastKg?`, `notes?` | admin, ou gestionnaire qui atteint la machine (`canAccessMachine`) ; un patient est refusé | Crée une séance de banc lestée `pending` (`kind: manual`, `origin: remote`, sans `userId`, avec `ballast`), aucune personne à bord (ANH-250). Retourne son id. Contrôles et codes de refus ci-dessous. |
| `requestStop` | mutation | `sessionId` | pratiquant ou admin / gestionnaire de la machine (sinon `session_not_found` pour une séance d'une autre organisation, `session_not_managed` pour une de la sienne) | `pending` → `failed` avec « Cancelled before start by … » (aucune alerte : c'est une annulation). `active` ou `interrupted` → pose `stopRequestedAt` (une seule fois) ; une séance `interrupted` reste ce qu'elle est, et le Pi lit la demande s'il revient avec la séance encore en cours. Autres statuts : rien. |
| `getMachineLive` | query | `machineId` | voir la machine | `{status, programsEnabled, live, stale, serverNow, medicalParametersVersion, medicalParametersStatus, medicalParametersReferenceVersion}` ou `null`. `stale` = pas d'état ou plus vieux que 90 s **au moment où la query s'exécute**. `serverNow` = l'heure du serveur dans cette réponse. Les champs médicaux sont calculés comme en §2 (`machines`). |
| `getSessionTelemetry` | query | `sessionId`, `sinceT?`, `limit?` | pratiquant ou admin / gestionnaire | Points du plus ancien au plus récent. `limit` par défaut 3600, borné à 1..7200 (les **derniers** points). Pour une séance dont la machine dit l'âge, le `t` servi et `sinceT` sont sur l'horloge du serveur ; sinon ce sont les dates écrites par la machine ([Deux horloges](#deux-horloges)). |
| `getTrainingSession` | query | `sessionId` | pratiquant ou admin / gestionnaire | Champs d'entraînement de la séance, nom de la machine, `interruptedAt` pour une séance `interrupted`, `endCode` pour un lancement refusé avant que sa machine l'arme, `ballast` pour une séance de banc lestée lancée du site (ANH-250), et `canStop` (statut `pending`, `active` ou `interrupted`, et droit d'arrêt). Pour une séance **active**, deux dates du point de plus grand `t`, celui que le site affiche (`null` toutes les deux sinon). `lastSignalAt` = sa réception par le serveur (`_creationTime` de sa ligne, pas son `t`), ou, sans point, le début daté par le serveur (`startedAt` d'une séance lancée du site, `_creationTime` d'une séance enregistrée par la machine). `lastMeasuredAt` = sa mesure selon la machine (son `t`), placée sur l'horloge du serveur quand la machine dit l'âge de sa séance ([Deux horloges](#deux-horloges)), `null` sans point : un point reçu à l'instant peut avoir été mesuré une heure plus tôt (renvoi après une coupure). `serverNow` comme pour `getMachineLive`. Le site n'affiche une valeur comme actuelle que si les deux dates ont moins de 20 s sur `serverNow` ([tableau-de-bord.md §6](tableau-de-bord.md#panneau-dentraînement-vue-en-direct)). La query se relance à chaque paquet de points. |

**Contrôles de `launchAutoSession`, dans l'ordre** (code de refus, traduit par
le site) :

1. Droits (`launcherRefusal`, la même règle que celle revérifiée à
   l'armement) : `launch_for_self_only` (un patient lance pour un autre),
   `launch_right_missing` (patient sans droit de lancement sur la machine,
   dans son organisation), `machine_not_managed` (admin ou gestionnaire qui
   n'atteint pas la machine), `user_not_managed` (pratiquant qu'il ne gère
   pas).
2. Machine et appartenance : `machine_not_found` (absente ou supprimée),
   `rider_not_allowed` (pratiquant qui n'est pas membre actif de l'organisation
   de la machine).
3. Aptitude et consentement : `rider_not_fit` si la dernière saisie n'est pas
   courante, `fit` et validée ; `fitness_expired` si sa date de validité est
   passée ; `consent_missing` si le consentement courant est absent ou retiré.
   Cet ordre est aussi celui des codes renvoyés dans `myLaunchRefusal`.
4. Machine : `machine_offline` (statut écrit `offline`) ; puis
   `incident_open` (ANH-145) tant qu'un incident de gravité haute de la
   machine est ouvert ou analysé ([`incidents`](#incidents--registre-des-incidents-anh-145)).
5. Paramètres médicaux : `medical_parameters_unavailable` si aucune version
   courante n'est inscrite ; `medical_parameters_unsigned` si le heartbeat a
   explicitement annoncé `null` (fichier absent ou signature non vérifiée sur
   le Pi). Ce refus arrive avant celui des programmes désactivés.
6. Programmes : `programs_disabled` (programmes auto désactivés : séances
   manuelles seulement, à la machine). Puis, depuis ANH-235,
   `medical_parameters_unannounced` : programmes activés, mais le dernier
   heartbeat n'a annoncé aucune version lisible (champ absent ou mal formé,
   gardé comme aucune). Avant, seul `null` était refusé et le serveur laissait
   ce cas à la console, qui revalide au départ.
7. Une séance à la fois (ANH-144) : `machine_busy` si la machine se dit en
   séance (`in_session`) ou a une séance qui peut la tenir ; puis `rider_busy`
   si le pratiquant en a une, sur
   n'importe quelle machine, de n'importe quelle organisation. Ce qui tient,
   et ce qui ne tient pas, est dit [plus bas](#revérification-à-larmement-anh-144).
   Avant ces deux contrôles, les lancements de ce pratiquant et de cette
   machine qui ont attendu plus que le délai sont passés `failed` (expirés),
   comme la tâche planifiée l'aurait fait : ils ne tiennent plus personne.
8. Programme : `programme_not_on_machine`.
9. Pratiquant : `user_not_found` (compte disparu), puis `rider_hr_max_missing`
   (ni FC max utilisable ni année de naissance), puis le refus de zone
   (`zone_above_ceiling`, puis `hard_max_above_hr_max`), puis
   `rider_birth_year_missing` (l'année est exigée **même** si la FC max est
   mesurée), puis `rider_too_young` (moins de `minRiderAge` ans dans la version
   courante). Une valeur enregistrée qui n'est pas un entier fini compte comme non renseignée (voir
   « Valeur utilisable » plus haut) : le lancement est refusé par
   `rider_hr_max_missing` pour la FC max, ou pour l'année de naissance sans FC
   max mesurée, et par `rider_birth_year_missing` pour l'année de naissance à
   côté d'une FC max mesurée. Rien n'est mis en file.
10. Durée : `invalid_duration` (un nombre fini, strictement positif), puis
    `duration_above_programme` (plus longue que celle du programme : un
    lancement ne fait que raccourcir un programme, ANH-137).

La séance créée copie le programme (zone, durée, ou la durée demandée),
`subjectHrMax`, `subjectAge`, `subjectLabel` (nom du pratiquant) et
`operatorName` (nom du lanceur).

**Contrôles de `launchBenchSession` (ANH-250), dans l'ordre.** Une séance de
banc lestée ne nomme aucun pratiquant : ni aptitude, ni consentement, ni âge,
ni FC max, ni paramètres médicaux, ni programmes ne sont lus. Elle partage la
limite de débit des lancements distants (`launchAutoSession`, cinq par minute
et par compte).

1. Droits (`benchLauncherRefusal`, la règle revérifiée à l'armement) :
   `bench_launch_staff_only` (un patient, même avec un droit de lancement : il
   ne lance qu'une séance à lui, et celle-ci n'a pas de passager),
   `machine_not_managed` (admin ou gestionnaire qui n'atteint pas la machine).
2. Machine : `machine_not_found` (absente, supprimée ou sans organisation).
3. Lest : `invalid_ballast_mass` si `ballastKg` est donné et n'est pas un
   nombre fini, supérieur à 0 et au plus `MAX_BALLAST_KG` (200 kg). Une borne
   sur ce qui est tapé (un chiffre de trop, 800 pour 80), pas une charge
   admissible du bras : rien sur la machine ne lit la masse.
4. Note : rognée, vide = aucune ; `notes_too_long` au delà de
   `MAX_LAUNCH_NOTES` (500 caractères).
5. Machine : `machine_offline` (statut écrit `offline`), puis
   `machine_contract_too_old` si le dernier heartbeat n'a pas annoncé un
   contrat de même majeure et de mineure 1.9 ou plus (`contractVersion`) :
   une console plus ancienne ne doit jamais recevoir ce lancement.
6. Une séance à la fois : les lancements expirés de la machine sont d'abord
   passés `failed` ; puis `machine_busy` si la machine se dit en séance ou a
   une séance qui peut la tenir.

La séance créée porte `startedById` et `operatorName` (le lanceur), `notes`,
`ballast: {massKg}` (`null` sans masse) et `channels: ["ECG"]`, dans
l'organisation de la machine. Action d'audit `session.bench_launched`.

### Fonctions internes (appelées par les routes HTTP)

| Fonction | Rôle |
|---|---|
| `updateLive` | Écrit `machines.live` (et `programsEnabled` s'il est fourni). Si l'état dit le variateur en défaut et que le précédent ne le disait pas, planifie l'alerte `drive_fault` (ANH-90). Refuse une machine dont la ligne a disparu (`machine_not_found`). |
| `syncProfiles` | Supprime tous les programmes de la machine, insère la nouvelle liste (dans l'organisation de la machine), met à jour `programsEnabled` et, depuis 1.12, `profilesDigest` (effacé quand il manque). Retourne `{count}`. |
| `getRoster` | Patients détenant le droit sur la machine **et membres actifs de son organisation** : `{userId, name, hrMax, birthYear, fit, fitnessValidUntil, consent, fitnessQuestionnaireVersion}` ([`roster` du contrat 1.6](../contracts/machine-api.json)). `hrMax` est celle que `launchAutoSession` utiliserait (mesurée, sinon estimée depuis l'année de naissance ; `null` si aucune n'est utilisable) ; `birthYear` est un entier ou `null`. `fit`, `fitnessValidUntil` et `consent` décrivent l'aptitude et le consentement dans l'organisation de la machine ; `fitnessQuestionnaireVersion` donne la version de la saisie validée qui rend `fit` vrai, sinon `null`. Aucune réponse au questionnaire ni note de validation n'est envoyée. La console 1.5 ignore ces champs ; la console 1.6 les vérifie avec `cleared_to_board` avant tout départ avec personne à bord ([console-locale.md](console-locale.md)). |
| `getPendingTrainingSession` | Premier lancement `pending` de la machine que la revérification à l'armement accepterait, au format attendu par le Pi, ou `null`. Deux formes, distinguées par `mode` (contrat 1.9) : `auto`, les champs de toujours (`profileId`, `subjectId`, `subjectHrMax`...) plus `mode` ; `bench` (ANH-250), `{sessionId, mode, occupancy: "ballast", ballastKg, notes, operatorName}`, sans programme, sans pratiquant, sans FC max. Un lancement de banc n'est offert qu'à un poll dont `X-Anheart-Contract` (argument `contract`, lu par la route) annonce 1.9 ou plus : une console plus ancienne ne le voit jamais, et son analyseur, qui exige `profileId`, `subjectId` et `subjectHrMax`, l'écarterait sans rien armer. Jamais un lancement expiré ni refusé, même avant le passage de la tâche planifiée, ni un lancement qui expire dans moins de `POLL_MARGIN_S` (45 s). |
| `markTrainingStarted` | Revérifie d'abord le lancement ([ci-dessous](#revérification-à-larmement-anh-144)). Refusé : la séance passe `failed` avec `endCode`, la machine reste comme elle était, et la fonction rend `{armed: false, code, message}`, que la route répond **409**. Une confirmation répétée d'un lancement déjà refusé ainsi reçoit la même réponse. Accepté : `pending` → `active`, `startedAt` = maintenant, machine `in_session`, et `{armed: true}`. Si la machine envoie sa date de début **et** l'âge de la séance : `startedAt` = cet âge avant maintenant (jamais avant le lancement, sinon l'âge n'est pas lu) et `machineStartedAt` = sa date. Une confirmation répétée d'un départ déjà confirmé (séance distante `active`), dont la machine n'a encore rien envoyé (ni point, ni événement, ni heartbeat qui nomme la séance, ni fin) et dont l'arrêt n'a pas été demandé, rend `{armed: true}` sans rien écrire dans les 90 s qui suivent le départ daté par le serveur à la première confirmation (`startConfirmedWithoutNews`, `REPEATED_START_WINDOW_MS`, contrat 1.8). Refuse une séance d'une autre machine (`session_not_found`) ou qui n'attend plus son départ pour une autre raison (`session_not_pending` : annulée sur le site, déjà démarrée hors du cas précédent, terminée). |
| `sweepPendingSessions` | Tâche planifiée toutes les minutes : passe `failed`, avec `endCode`, tout lancement `pending` (`kind: auto`, ou séance de banc lestée lancée du site) que la revérification refuse, expirés compris, et planifie pour chacun l'alerte `session_failed` (ANH-90). Rend `{failed}`. Les séances de l'ancien mode ne sont pas touchées. |
| `interruptSilentSessions` | Tâche planifiée toutes les minutes (`interrupt-silent-sessions`), à part de `check-offline-machines` : passe `interrupted`, avec `interruptedAt`, toute séance `active` (`kind` renseigné) dont Convex n'a eu aucune nouvelle depuis `SESSION_SILENCE_MS`, jamais `completed` ni `failed`. Lit `INTERRUPT_BATCH` (50) séances au plus par transaction et planifie aussitôt la page suivante. Rend `{marked, done}` ([§7](#7-tâche-planifiée)). |
| `registerLocalSession` | Crée (une seule fois par `localRef`) une séance `active`, `origin: local`, dans l'organisation de la machine, et passe la machine `in_session`. Le pratiquant nommé par la machine n'est gardé que s'il est membre actif de cette organisation ; la séance est enregistrée dans tous les cas. `startedAt` = la date envoyée par la machine. Si elle dit aussi l'âge de la séance : `startedAt` = cet âge avant maintenant, et sa date devient `machineStartedAt` ([Deux horloges](#deux-horloges)). Un second appel avec le même `localRef` renvoie la séance sans la redater. |
| `endTrainingSession` | `completed` ou `failed` avec `endReason`, machine `online`, `interruptedAt` effacé. Une séance `interrupted` est terminée comme une séance active : la fin arrivée tard la clôt avec sa date et sa raison. Idempotent. `endedAt` = la date de fin écrite par la machine, ou la réception si elle n'en envoie pas. Pour une séance qui a un axe machine, la date de la machine est placée sur l'horloge du serveur, et jamais avant `startedAt`. Planifie le résumé provisoire de la séance (`sessionReports.summarizeTelemetry`, ANH-89) et, pour une séance `failed`, l'alerte `session_failed` (ANH-90). |
| `getTrainingStatus` | `{status, active, stopRequested}`. `active` vaut vrai pour une séance `active` **et** pour une séance `interrupted` : le Pi arrête sa séance sur `active: false`, et Convex ne demande jamais l'arrêt d'une séance faute d'en avoir des nouvelles. |
| `storeTelemetry` | Insère les points de la séance (qui doit appartenir à la machine), dans l'organisation de la séance, **une seule fois chacun**. Un point déjà stocké (même `(sessionId, t)`) est compté dans `duplicates` ; pour une séance qui a un axe machine, un point daté hors de la séance est compté dans `rejected`, comme un point dont l'`elapsedS` est négatif ; aucun n'est écrit. Retourne `{stored, duplicates, rejected}`. |
| `storeEvents` | La même chose pour les événements : un événement est un `(sessionId, seq)`. Retourne `{stored, duplicates, rejected}`. Les événements nouvellement stockés peuvent planifier une alerte `safety_verdict` ou `drive_fault` (ANH-90). |

Les refus de `markTrainingStarted`, `registerLocalSession`,
`endTrainingSession`, `storeTelemetry` et `storeEvents` sont levés par
`machineError(code, message)` (`convex/lib/contract.ts`) : la route les
renvoie avec leur code stable (voir [section 6](#6-routes-http-machine-convexhttpts)).
Le refus à l'armement n'est pas levé : il doit écrire l'échec de la séance,
qu'une erreur annulerait. `markTrainingStarted` le rend, et la route répond 409.

### Revérification à l'armement (ANH-144)

Un lancement est vérifié au clic sur le site, puis **de nouveau** au moment
où la machine l'arme : ce qui a changé pendant qu'il attendait compte. La même
fonction (`armingRefusal`) sert à trois endroits : le poll (un lancement
qu'elle refuserait n'est pas offert), la confirmation du départ
(`markTrainingStarted`, route `training/start`) et la tâche planifiée
`sweep-pending-sessions` (toutes les minutes). Dans l'ordre, avec le code
stable du refus (`ARMING_REFUSALS`, `convex/training.ts`, et
`arming_refusals` de `contracts/machine-api.json`) :

| # | Contrôle | Code |
|---|---|---|
| 1 | Le lancement attend depuis **au plus** `PENDING_SESSION_TTL_S` (300 s par défaut), compté depuis le lancement (`startedAt` d'une séance `pending`), sur l'horloge du serveur. `endReason` vaut alors « expired before the machine armed it ». | `expired_before_start` |
| 2 | La machine existe et n'est pas supprimée. Une machine supprimée est refusée à sa clé (401) avant que son départ soit lu : ce code est surtout celui qu'écrit la tâche planifiée. | `machine_deleted_before_start` |
| 3 | La machine est toujours dans l'organisation de la séance. | `organization_changed_before_start` |
| 3 bis | Depuis 1.10 (ANH-145), aucun incident de gravité haute de la machine n'est ouvert ou analysé. | `incident_open` |
| 4 | Celui qui a lancé (`startedById`) pourrait lancer **maintenant** cette séance, dans l'organisation de la machine, sous la règle de `launchAutoSession` : un patient pour lui-même, avec son droit de lancement (`machine_user_permissions`) ; un gestionnaire sur une machine qu'il gère, pour un patient qu'il suit ; un admin de l'organisation ; l'admin Anheart. Son rôle est relu dans ses adhésions actives (`rolesHeldNow`, `convex/lib/auth.ts`), pas dans un jeton : personne n'appelle à ce moment-là. Le pratiquant a toujours son compte (ni effacé, ni marqué supprimé dans Clerk) et reste membre actif de l'organisation. Un lancement sans `startedById` est refusé. | `right_revoked_before_start` |
| 5 | Depuis 1.6 (ANH-143), la dernière saisie d'aptitude est de la version courante du questionnaire, `fit` et validée, sa validité n'est pas dépassée, puis le consentement au texte courant est actif dans l'organisation de la séance. Un changement pendant l'attente est refusé, dans cet ordre. | `rider_not_fit`, `fitness_expired`, `consent_missing` |
| 6 | L'âge du pratiquant est connu et atteint l'âge minimum (`minRiderAge`) de la version médicale courante. | `age_refused_before_start` |
| 7 | La FC max retenue du pratiquant est connue et **égale** à `subjectHrMax`, celle que le lancement a donnée à la machine, qui y ajuste le programme. Une valeur changée, même dans le bon sens, est refusée sans recalcul : la machine ne tourne jamais sur l'ancienne. L'estimation par l'âge peut changer au 1er janvier (UTC), selon l'âge (de 41 à 42 ans, elle reste à 179 bpm) : un lancement en attente à ce moment-là peut être refusé. | `hr_max_changed_before_start` |
| 8 | Le pratiquant n'a aucune autre séance qui peut le tenir (règle ci-dessous), par exemple une séance démarrée à une autre machine pendant que celle-ci attendait. | `rider_busy` |
| 9 | Depuis 1.12, au départ seulement (`training/start`) : la machine tient la liste de programmes d'où le lancement a été fait. L'empreinte qu'elle envoie avec son départ est celle que le lancement a enregistrée ; un lancement fait sans empreinte et confirmé avec une, ou fait avec une et confirmé sans, est refusé aussi. Les deux absentes : une console antérieure, armée comme avant. Ni le poll ni la tâche de chaque minute ne le jugent : seule la machine sait ce qu'elle tient au départ. | `programme_changed` |

La zone cible n'est pas revérifiée à l'armement : aucune version ne peut être
inscrite pendant qu'un lancement auto attend.

**Séance de banc lestée (ANH-250, contrat 1.9).** Après les contrôles 1 à 3,
un lancement de banc ne passe ni par le contrôle des incidents (3 bis :
personne à bord, ANH-145) ni par aucun contrôle de pratiquant (4 à 8) : celui
qui l'a lancé pourrait encore le lancer, c'est-à-dire qu'il est admin ou
gestionnaire et atteint la machine, son rôle relu dans ses adhésions actives
(`rolesHeldNow`, `benchLauncherRefusal`), sinon `right_revoked_before_start` ;
puis aucune autre séance ne peut tenir la machine, sinon `machine_busy`
(nouveau refus à l'armement en 1.9, seulement pour un lancement de banc). Un
lancement de banc ne bloque pas l'inscription d'une version des paramètres
médicaux (`settlePendingLaunchesForRegistration`) : rien de lui n'en dépend.

Les lancements auto déjà expirés sont échoués au moment de l'inscription.

Un lancement refusé passe `failed`, avec `endedAt`, `endReason` (la phrase
anglaise du refus) et `endCode` (le code). Chaque code de refus à l'armement
est aussi dans la table `convex/lib/errors.ts`, et le site le traduit comme
tout code de cette table (`errors.<code>`) : « Séance échouée » puis « Droit
retiré avant le départ », par exemple
([tableau-de-bord.md §5.3](tableau-de-bord.md#53-lancer-une-séance-auto)).
Chaque échec de ce genre, qu'il vienne de la tâche planifiée, de la route de
départ, d'un nouveau lancement qui expire le précédent ou de l'inscription
d'une version qui échoue les lancements expirés, est aussi une alerte
`session_failed` à ses gestionnaires (ANH-90,
[§5](#notificationsts-alertes-aux-gestionnaires-anh-90)) : `failBeforeStart`
ne fait que la planifier, une mutation à part l'écrit, et rien de ce qui s'y
passe ne peut faire échouer ni annuler la tâche, la route ou le lancement.
L'alerte porte l'identifiant de la séance, rien du pratiquant ; la page des
alertes traduit son `endCode`.
Une séance échouée ainsi n'est ni active ni en attente pour les compteurs du
tableau de bord.

**Délai d'attente.** `PENDING_SESSION_TTL_S` est une variable d'environnement
du déploiement Convex (`npx convex env set PENDING_SESSION_TTL_S 300`), en
secondes entières, de 90 à 600. Absente, ou toute autre valeur : 300. Elle
n'est posée sur aucun déploiement aujourd'hui. La confirmation applique le
délai à l'instant même ; la tâche planifiée passe le lancement `failed` dans
la minute qui suit. Le poll cesse de l'offrir **45 s avant** l'échéance
(`POLL_MARGIN_S`) : la console de ce dépôt demande le départ après la confirmation
de son opérateur, avant d'armer, et n'arme que sur un 2xx de `training/start`.
Sur un 409, elle n'arme pas et n'envoie pas de fin ; une console antérieure, qui
arme avant de confirmer, s'arrête aussitôt sur la rampe ordinaire. Une confirmation reste acceptée jusqu'à
l'échéance elle-même. La borne basse de 90 s laisse un lancement offert 45 s
au moins.

**Une séance à la fois.** Une séance **tient** son pratiquant et sa machine
quand elle est :

- `pending` et pas expirée (une séance `pending` de l'ancien mode, sans
  `kind`, tient sa machine comme avant, jusqu'à son annulation ou sa
  migration, mais pas son pratiquant) ;
- `active` (séance d'entraînement) ;
- `interrupted` tant que sa machine ne s'est pas manifestée depuis
  (`lastHeartbeat` ≤ `interruptedAt`) : elle peut encore tourner, sur une
  machine dont le lien est coupé. Une machine qui a envoyé un heartbeat
  depuis sans la nommer ne la fait pas tourner, puisqu'un heartbeat qui la
  nomme l'aurait rendue `active` : elle ne tient plus rien. Une séance
  **auto** interrompue ne tient plus rien non plus passé son départ, plus sa
  durée prévue, plus la marge de rampe, que sa machine existe encore ou non
  (borne d'ANH-233, ci-dessous).

`completed`, `failed` et les séances démarrées de l'ancien mode ne tiennent
rien. `launchAutoSession` refuse `machine_busy` et `rider_busy` sur cette
règle, `launchBenchSession` `machine_busy` ; la revérification à l'armement
(poll, confirmation du départ, tâche planifiée) refuse `rider_busy`, et
`machine_busy` pour un lancement de banc. Toutes passent par la même règle
(`mayHold`, `convex/training.ts`). Deux lancements
simultanés ne passent pas tous les deux : une mutation Convex est
transactionnelle, la seconde relit ce que la première a écrit. Le refus
`rider_busy` ne dit ni quelle machine ni quelle organisation tient le
pratiquant.

**Borne d'une séance auto interrompue (ANH-233).** Une séance auto `interrupted` cesse de tenir son pratiquant et sa machine
après `départ + totalDurationS + AUTO_RAMP_MARGIN_MS` (11 min,
`convex/training.ts`), sur l'horloge du serveur. Le départ est `startedAt`,
mais jamais avant que le serveur ait connu la séance (`_creationTime`) : une
séance déclarée par sa machine sans `sessionAgeMs` porte la date de
l'horloge de la machine, qui peut retarder. La marge couvre ce qu'une
console qui fonctionne peut encore faire d'un programme après sa durée
prévue, avec ses fichiers livrés :

- elle arme au plus 90 s après le départ daté par le serveur (confirmation
  répétée, `REPEATED_START_WINDOW_MS`, contrat 1.8) ;
- sa règle `session_overrun` met fin à un programme qui tourne encore 30 s
  après sa durée ([console-locale.md](console-locale.md)), et une fin
  ouverte à temps (STOP, verdict de fréquence cardiaque) ne s'ouvre pas plus
  tard ;
- la descente de cette fin, comme le runtime l'attend, depuis la vitesse
  nominale de 1380 tr/min moteur : la marche aux limites de mouvement
  signées, jugée au plus grand rayon qu'une console accepte
  (`MAX_ARM_RADIUS_M`, 5 m), plus le passage à zéro, ou deux fois la vitesse
  sur la pente d'un programme (15 tr/min par seconde), la plus longue des
  deux, plus les 4 s de rampe du variateur : 188 s avec les fichiers livrés
  (164 s de marche, 184 s de pente) ;
- puis toute la récupération du programme, de nouveau : une fin ouverte
  tard la refait entière (300 s dans les programmes livrés), moteur arrêté,
  le passager à bord et surveillé.

Soit 608 s, arrondies à la minute supérieure : 11 min.
`contracts/hold-bound.json` porte cette marge et
`REPEATED_START_WINDOW_MS`, auxquels `convex/interruptedSessions.test.ts`
tient les deux constantes. `raspberry-pi/tests/test_hold_bound.py` refait le
calcul avec le code et les fichiers de la console
(`config/medical_parameters.json`, `config/profiles.default.json`, la pente,
la grâce, la rampe du variateur) et échoue si la marge n'est plus ce pire
cas arrondi à la minute : des limites de mouvement plus lentes signées
(ANH-98), une pente plus lente ou une récupération livrée plus longue le
font échouer. Au delà, la séance reste `interrupted` : le
serveur ne la déclare pas finie, `getTrainingStatus` répond toujours
`active: true` à sa machine, `requestStop` reste possible, la fin envoyée
tard la clôt comme avant, et les listes et les compteurs la montrent comme
avant. Seule la retenue cesse de compter. Une machine supprimée (sa clé est
refusée, elle ne peut plus nommer sa séance) ne libère rien plus tôt : la
même borne s'applique.

La borne vaut pour la machine comme pour le pratiquant. Sur la machine
elle-même, elle ne change presque rien : une machine muette passe hors ligne
au passage suivant de `check-offline-machines` (`machine_offline`, refusé
avant `machine_busy`), une machine supprimée est refusée
(`machine_not_found`), et dès qu'elle envoie un heartbeat la règle
ci-dessus décide (nommée, la séance redevient `active` et tient tout). Une
seule règle pour les deux évite deux définitions d'une séance ouverte.

**Décision ouverte (EX-2).** Une séance **manuelle** interrompue, ou une
séance auto de durée inconnue (déclarée par sa machine sans
`totalDurationS`), tient toujours son pratiquant et sa machine sans borne
tant que sa machine se tait. Pour une séance manuelle, la borne est à fixer
avec le responsable médical, ou remplacée par une action d'administration
auditée « clore comme abandonnée » ; la décision revient au chef de projet,
avant la mise en production.

**Point ouvert.** Un programme personnalisé dont la récupération
(`recovery_s`) dépasse celle des programmes livrés n'est pas couvert par la
marge : la console n'en plafonne pas la récupération, et le serveur ne la
connaît pas (`machine_profiles` ne la porte pas). À trancher avec la
décision ci-dessus. Un programme au-dessus de la vitesse nominale n'en est
pas un : la console refuse tout programme au-dessus du plafond avec
personne à bord, lui-même au plus `MOTOR_MAX_RPM`, au plus 1380 tr/min.

**Limites.** Une séance `interrupted` dont la machine ne revient jamais (et
dont la fin n'arrive jamais) n'est close par aucune fonction : une séance
auto cesse de tenir à sa borne, une séance manuelle tient son pratiquant et
sa machine sans fin (décision ouverte ci-dessus). La console de ce dépôt demande le départ après
la confirmation de son opérateur et avant d'armer, et n'arme que sur un 2xx
de `training/start`. Sur un 409, elle n'arme pas et n'envoie pas de fin ;
une console antérieure, qui arme avant de confirmer, s'arrête aussitôt sur
la rampe ordinaire. Le poll n'offrant déjà pas un lancement refusé, il reste
les secondes entre le poll et la confirmation. Une confirmation restée sans
réponse (réseau coupé) ne fait pas armer la console. La tâche planifiée passe
pendant ce temps le lancement `failed` (expiré, ou refusé pour une autre
raison), ce qui libère son pratiquant. Si Convex a accepté la confirmation
mais que son 2xx s'est perdu, la séance est `active` et la console non armée.
Une nouvelle confirmation reçoit 200 sans rien changer tant que la machine
n'a rien envoyé de la séance (ni point, ni événement, ni heartbeat qui la
nomme, ni fin) et que son arrêt n'a pas été demandé, dans les 90 s qui suivent
le départ daté par le serveur à la première confirmation
(`REPEATED_START_WINDOW_MS`), et la console arme alors (contrat 1.8) ; tout
autre cas reste refusé comme avant. La console garde pour cela l'offre restée
sans réponse que le poll ne propose plus, 60 s au plus après le clic ; les
90 s couvrent ces 60 s, un pas de sa boucle (1 s), les délais de sa requête
(3 s par phase) et une marge. Sans nouveau clic dans ces 60 s, la machine
reste tenue jusqu'à l'interruption, comme avant.

---

## 5. Autres fonctions publiques

### Codes d'erreur des fonctions du site (ANH-194 et ANH-90)

Convex masque en production le texte d'une `Error` simple : le site n'afficherait
qu'une phrase générique avec une référence. Les refus des fonctions que le site
appelle sont donc des `ConvexError` dont la donnée est un **code stable**, par
exemple `machine_in_session` : `throw refusal("machine_in_session")`. La table
des codes et de leur sens est unique, `convex/lib/errors.ts`, avec les codes
déjà levés ailleurs (invitations, profil en attente, `rate_limited` du
limiteur par compte, levé comme un objet `{code, message, retryAfterMs}`). Le
site traduit chaque code par la clé `errors.<code>` de `messages/fr.json` et
`messages/en.json` (`lib/feedback.ts`). `convex/errors.test.ts` vérifie que
chaque code a ses deux traductions, qu'aucune traduction n'est sans code,
et que les codes écrits en place dans les sources du dossier sous la forme
`new ConvexError("code")` ou `new ConvexError({ code: "code", ... })` sont dans
la table. Cette recherche textuelle lit les codes littéraux entre guillemets
doubles, formés d'une lettre minuscule puis de minuscules, chiffres ou `_`,
avec le champ `code` en tête pour un objet ; elle ne suit pas les variables
ni les appels aux helpers. Les codes passés à `refusal(...)` sont contraints
par son paramètre de type `DashboardErrorCode`, issu des clés de la table.
Ceux de `machineError(...)` sont de type `MachineErrorCode` et relèvent du
contrat machine (`contracts/machine-api.json`, via `convex/lib/contract.ts`).
Le test vérifie aussi quelles phrases restent (ci-dessous).

Ce qui lève un code : `users.ts` et `machines.ts` (ANH-194) ; depuis ANH-90,
la connexion (`not_authenticated`, `account_not_registered`), les refus
d'organisation (§3), tout `training.ts` (droit de lancement, physiologie,
droits du lanceur, machine hors ligne ou occupée, programme, pratiquant,
zone et FC limite du programme, âge, durée, arrêt d'une séance ; les codes
`machine_busy`, `rider_busy` et ceux du refus à l'armement viennent
d'ANH-144), `softwareReleases.ts`, `recordStorage.remove` et
`notifications.ts`. Aucune fonction que le site appelle ne refuse plus avec
une phrase anglaise. `machines.recordHeartbeat`, interne, garde une `Error` simple : elle
est lue par la route du heartbeat et répondue à la machine avec les codes du
contrat (§6). Les codes de l'API machine sont une autre liste, partagée avec
le Pi : `contracts/machine-api.json`.

ANH-139 ajoute deux codes à `training.launchAutoSession` :

| Code | Sens |
|---|---|
| `medical_parameters_unavailable` | Aucun paramètre médical courant n'est enregistré sur le serveur ; le lancement distant échoue fermé. |
| `medical_parameters_unsigned` | La machine a annoncé `medicalParametersVersion: null` ; le Pi est en mode banc et ne peut pas démarrer une séance auto. Ce contrôle passe avant `programs_disabled`. |
| `medical_parameters_unannounced` | Programmes activés, et le dernier heartbeat de la machine n'a annoncé aucune version médicale lisible (champ absent ou mal formé) : aucun lancement auto tant qu'elle n'en annonce pas une (ANH-235). Ce contrôle passe après `programs_disabled`. |

ANH-146 ajoute cinq codes au retour du passager (`sessionFeedback.ts`).
Aucun ne cite une valeur saisie :

| Code | Sens |
|---|---|
| `feedback_rider_only` | L'appelant lit la séance mais n'en est pas le passager : seul le passager donne ou modifie son retour depuis le site. |
| `feedback_not_eligible` | La séance n'a pas eu de personne à bord (atelier, ancien mode d'enregistrement). |
| `feedback_session_not_ended` | La séance n'est pas terminée, ou n'a pas de date de fin. |
| `feedback_window_closed` | Plus de 24 h ont passé depuis la fin de la séance. |
| `feedback_invalid` | Une note qui n'est pas un entier de 0 à 10, un ressenti hors de la liste, un texte de plus de 500 caractères une fois rogné. |

Une séance que l'appelant ne peut pas lire répond `session_not_found`, comme
une séance inconnue.

ANH-137 ajoute les codes du catalogue de programmes (`programmes.ts`) :

| Code | Sens |
|---|---|
| `programme_refused` | La validation du Pi refuse le programme. Levé comme un objet `{code, message, violations}` : `message` est le message du Pi (`detail` de `plan.py`, par exemple `training profile refused: zone_above_subject_ceiling`) et `violations` ses valeurs de `Violation`, dans son ordre. La page affiche `message` tel quel. |
| `programme_not_found` | Le programme n'existe pas. |
| `programme_wrong_status` | Le programme n'est pas dans l'état d'où part la transition demandée. |
| `programme_id_taken` | Un autre programme porte déjà ce `profileId`, ou c'est l'identifiant d'un programme de secours livré avec la console (`standard_30_min`, `standard_45_min`, ANH-138). |
| `programme_self_validation` | L'admin a créé le brouillon ou l'a réécrit en dernier. |
| `programme_medical_version_unavailable` | Aucune version des paramètres médicaux n'est enregistrée : c'est le cas de la production tant qu'ANH-98 n'a pas livré les valeurs signées, et aucun programme ne peut y être validé. |
| `programme_medical_version_not_current` | Le brouillon a été vérifié pour une autre version que la version courante : l'enregistrer de nouveau. |
| `programme_simulation_report_missing` | Aucun rapport de simulation joint. |
| `programme_catalog_too_large` | Publié, le programme rendrait le texte signé du catalogue plus grand que `max_payload_bytes` (500 000 octets), au-delà de ce qu'une console lit (ANH-138). |
| `invalid_medical_signoff` | Signataire vide ou de plus de 200 caractères, note de plus de 1000, date qui n'est pas en ms entières, antérieure à 2024 ou à plus d'un jour dans le futur. |

Un rapport refusé (type, taille, âge) répond `invalid_registry_file`, comme
une pièce jointe du registre.

ANH-145 ajoute quatre codes, du lancement et du registre des incidents :

| Code | Sens |
|---|---|
| `incident_open` | Un incident de gravité haute de la machine est ouvert ou analysé : `launchAutoSession` refuse, et c'est aussi un refus à l'armement (409, contrat 1.10). |
| `programme_changed` | Code de fin seulement (contrat 1.12) : la machine ne tenait plus, au départ, la liste de programmes d'où le lancement a été fait, ou ne pouvait pas la lui comparer. Il faut relancer. |
| `incident_not_found` | L'incident n'existe pas, ou sa machine n'est pas atteinte par l'appelant : même réponse. |
| `incident_closed` | L'incident est clos : il n'est plus ni analysé ni clos de nouveau. |
| `drive_intervention_required` | Un défaut variateur `manual_reset_only` (ou illisible) de la machine n'est pas clos, ou aucune entrée `intervention` écrite depuis sa dernière ouverture ne le nomme : pas de séance programmée (`launchAutoSession`). Une séance de banc reste possible (ANH-149). |
| `invalid_logbook_entry` | Une entrée du carnet hors de ses bornes : ligne de 3 à 200 caractères, détails de 3 à 2000, date ni future ni d'avant la création de la machine, incident nommé par une intervention seulement. |
| `invalid_logbook_file` | La pièce jointe n'est pas un PDF, JPEG ou PNG de 10 Mio au plus envoyé depuis moins d'une heure, ou elle est déjà jointe. |
| `logbook_kind_not_allowed` | L'appelant ne peut pas écrire ce type d'entrée (un admin d'organisation écrit des notes seulement ; les types du serveur ne s'écrivent pas à la main). |
| `logbook_incident_mismatch` | L'incident nommé par l'intervention n'existe pas ou n'est pas de cette machine. |
| `incident_text_required` | La cause ou l'action manque (vide une fois rognée) ou dépasse `INCIDENT_TEXT_MAX` (2000 caractères). |

ANH-141 ajoute les codes de la configuration des machines (`machineConfigs.ts`) :

| Code | Sens |
|---|---|
| `invalid_machine_config` | La console refuserait les valeurs. Levé comme un objet `{code, message, problems}` : chaque problème `{key, detail}` dans les mots et l'ordre de la console ; le formulaire les montre tous d'un coup. |
| `machine_config_not_found` | La révision n'existe pas, ou sa machine est supprimée ou hors d'atteinte de l'appelant : même réponse. |
| `machine_config_wrong_status` | La révision n'est plus dans l'état d'où part l'étape (approuver un brouillon ; refuser un brouillon ou une révision approuvée non appliquée). |
| `machine_config_unchanged` | La proposition est la révision en vigueur, mot pour mot. |
| `machine_config_keys_not_allowed` | Un admin d'organisation propose ou approuve une autre clé que `name` et `location`, ou une révision qui porte une clé de sûreté changée. |
| `machine_config_self_approval` | Une clé de sûreté change : l'auteur ne l'approuve pas, un autre admin Anheart le fait. |
| `machine_config_safety_needs_admins` | Une clé de sûreté change dans une révision proposée par un admin d'organisation : elle n'est pas approuvable, un admin Anheart la propose. |
| `machine_config_stale` | La proposition a été écrite depuis une autre révision que celle en vigueur maintenant (`basedOn`) : un formulaire resté ouvert ne défait pas ce qui a été approuvé depuis. Recharger la révision en vigueur. |
| `machine_config_reason_required` | Le motif d'un refus fait moins de 3 ou plus de 500 caractères une fois rogné. |

### Fonctions par fichier

Résumé des fonctions les plus utilisées par le site. Dans ces tableaux,
« admin » sans précision veut dire l'admin Anheart **ou** l'admin de
l'organisation concernée, et toute lecture ou liste est limitée à
l'organisation de l'appelant, sauf pour l'admin Anheart
([§3](#3-règles-dautorisation)).

### `audit.ts` (ANH-167)

| Fonction | Type et autorisation | Rôle |
|---|---|---|
| `list` | Query ; admin Anheart : toutes les organisations et les actions globales ; `org_admin` : son organisation seulement ; autres rôles refusés. | Journal par `at` décroissant, filtré et paginé par curseur Convex. Renvoie `page`, `isDone`, `continueCursor`. |

`paginationOpts` est obligatoire (`numItems`, `cursor`, selon le validateur
Convex). Les filtres facultatifs sont `organizationId`, `actorId`
(identifiant d'utilisateur ou de machine), `actorRole`, `action`,
`targetType`, `targetId`, `from` et `to` (ms Unix, début inclus, fin exclue).
L'organisation d'un `org_admin` est imposée par le serveur. Demander une
autre organisation, donner un `targetId` sans `targetType`, ou une période
avec `from >= to` renvoie une page vide.

[`convex/lib/auditIndex.ts`](../convex/lib/auditIndex.ts) choisit l'index
selon cette priorité : cible complète, acteur, rôle d'acteur, action, type
de cible, date ;
avec la variante d'organisation quand elle est fixée. La période porte sur
l'index et les autres filtres sont appliqués avant la pagination.

Chaque ligne renvoyée reprend les champs du journal et ajoute
`organizationName`, `actorLabel`, `targetLabel`, sans e-mail. Les libellés
viennent des comptes et machines actuels, pas d'une copie de leurs noms au
moment de l'action ; une cible autre qu'un utilisateur ou une machine, un
identifiant invalide ou une ligne supprimée donne un libellé `null`.
L'interface est décrite dans
[tableau-de-bord.md](tableau-de-bord.md#audit--frdashboardaudit).

### `convex/lib/audit.ts` (ANH-167)

La bibliothèque définit les actions, leurs cibles et `audit(ctx, entry)`.
Les 51 actions couvrent comptes et invitations, appartenances Clerk, liens
gestionnaires et droits de lancement, changement de physiologie sans les
valeurs, soumission et validation d'aptitude sans réponses ni verdict, consentements, lancement et
arrêt de séances, clés machine, création/suppression/restauration de
machines, registre et niveaux de validation, versions logicielles et
médicales, suppression d'enregistrements, catalogue de programmes.

La liste de référence est `SENSITIVE_MUTATIONS` dans
[`convex/lib/audit.ts`](../convex/lib/audit.ts) : 51 mutations publiques ou
internes, avec leurs actions attendues. Les actions Convex et routes HTTP
font écrire leurs effets par ces mutations. `NON_SENSITIVE_MUTATIONS`
classe toutes les autres avec un motif : télémétrie et états transitoires,
synchronisation opérationnelle, calculs de résumés, dépôts de fichiers,
notifications, changements de nom/langue et les trois migrations de
`convex/migrations/`. Les purges de
ces autres données ne purgent jamais `audit_log`.

`users.getOrCreateUser` est sensible : chaque écrivain d'une appartenance
trace son propre effet une seule fois. La connexion écrit
`membership.created` lorsqu'elle insère une appartenance active, et
`membership.role_changed` lorsqu'elle change le rôle d'un miroir actif ;
la source est `site`, l'acteur est le compte avec son rôle effectif dans
cette organisation. Le webhook écrit `membership.created` à l'insertion
active ou au passage inactif vers actif, y compris une réintégration ou
l'acceptation d'une invitation, sans ajouter en plus un changement de rôle.
Une ligne déjà active ne donne une ligne de rôle que si celui-ci change et
que l'appartenance reste active ; une suppression ne trace que la désactivation.
Une ligne qui reste inactive ne donne aucune création.
Connexion puis webhook, ou webhook puis connexion, produisent
une seule création au total. Une appartenance ouverte par la seule
connexion est tracée par la connexion. Le webhook trace aussi
`user.linked_to_account` et chaque `patient_gestionnaire.assigned` qu'il
crée, avec l'acteur système et la source `webhook`.
La connexion réutilise l'organisation déjà chargée pour attribuer son audit,
sans la relire ni permettre un saut silencieux de cette écriture.

`fitness.submitFitnessAnswers` écrit `fitness.submitted`, cible
`fitness_assessment`, avec seulement `userId` : une nouvelle saisie remplace
l'aptitude précédemment validée. `recordStorage.enforceRetention` écrit
`record.deleted` par séance dont l'enregistrement est supprimé, avec la
source `cron` et l'organisation de la séance. Cette rétention des fichiers
de séance est distincte du journal d'audit, qui n'a aucune purge.

Les appels de physiologie, de rôle et d'identité du registre sans changement
réel ne donnent aucune ligne. Pour la physiologie changée par l'admin Anheart,
seules les appartenances actives du patient déterminent les organisations ;
sans appartenance active, la ligne n'a pas d'organisation. Les relations
gestionnaires dormantes ne comptent pas. Pour la suppression de compte,
les organisations viennent des appartenances et relations supprimées.
Un appelant non admin attribue ces lignes à son organisation ; le miroir
principal `users.organizationId` ne suffit pas.

Pour ajouter une mutation sensible :

1. Déclarer son action fermée et sa cible si elles n'existent pas encore,
   puis ajouter la mutation et ses actions dans `SENSITIVE_MUTATIONS`.
2. Appeler `await audit(ctx, ...)` après l'effet, dans la même mutation,
   avec l'organisation et l'acteur autorisés, sans donnée de santé ni texte
   libre ; un refus ou un rejeu sans effet ne doit pas ajouter de ligne.
3. Ajouter dans `SCENARIOS` de
   [`convex/auditCompleteness.test.ts`](../convex/auditCompleteness.test.ts)
   un scénario passant par la fonction enregistrée et vérifiant l'effet
   et la ligne attendue. Le test compare exactement les clés des scénarios
   à celles de la liste et observe chaque action déclarée.

ANH-137 a ajouté de cette façon les six actions du catalogue de programmes,
cible `programme`, lignes sans organisation (lisibles par l'admin Anheart
seul) : `programme.created`, `programme.updated` (avec `fields`, les champs
changés), `programme.report_attached`, `programme.validated` (avec
`medicalParametersVersion`), `programme.published` et `programme.retired`.
ANH-141 (configuration approuvée) ajoutera les siennes de la même façon.
ANH-145 a ajouté `incident.analyzed` et `incident.closed` (cible `incident`,
détail `machineId` seul : ni la cause ni l'action, texte libre, n'entrent dans
le journal ; elles restent sur l'incident). ANH-149 a ajouté
`logbook.entry_added` (cible la machine, détail `fields` = le type de
l'entrée : ni sa ligne ni ses détails) ; les entrées que le serveur écrit
le sont dans des mutations déjà auditées, ou dans le heartbeat, qui ne l'est
pas.

ANH-141 a ajouté, cible `machine_config` (la révision) et détail `machineId`
et `version` (le numéro de révision) : `machine_config.proposed` et
`machine_config.approved` (avec `fields`, les clés qui changent par rapport à
la révision appliquée : le diff, dont les valeurs restent sur les deux
révisions, jamais réécrites), `machine_config.rejected` (par un admin, ou une
révision remplacée), `machine_config.applied` et `machine_config.refused`
(acteur `machine`). Ni le nom, ni le lieu, ni un motif, ni la raison d'un
refus de la machine n'entrent dans le journal : texte libre, ils restent sur
la révision.

ANH-115 a ajouté `commissioning.recorded` (cible la machine, acteur `machine`,
sans détail) : une mise en service enregistrée. Ni son verdict, ni ses écarts,
ni qui l'a lancée n'entrent dans le journal : ils restent sur
l'enregistrement.

`audit()` lit une fois les métadonnées de requête puis insère une ligne,
sans autre lecture, contrôle métier ni chemin de refus ajouté. Son contrat
ne peut donc pas refuser une demande d'arrêt autorisée. Une défaillance de
base ou du runtime reste un échec de transaction, comme pour toute
insertion ; l'audit n'est pas une écriture asynchrone indépendante.

### `fitness.ts` et `convex/lib/fitness.ts` (ANH-143)

| Fonction | Type et autorisation | Rôle |
|---|---|---|
| `submitFitnessAnswers` (mutation) | Connecté ; soi-même, ou gestionnaire / administrateur du passager | Vérifie la version et toutes les réponses avec `CURRENT_QUESTIONNAIRE`, calcule l'outcome, puis ajoute une saisie non validée. Les erreurs sont `questionnaire_outdated` ou `fitness_answers_invalid`. |
| `validateFitnessAssessment` (mutation) | Gestionnaire du passager ou administrateur ; jamais le passager lui-même | Valide uniquement la dernière saisie courante. Un résultat `fit` exige une date de fin entière, future, au plus `4133980800000` ms Unix (`2101-01-01T00:00:00Z`) et dans la limite de `maxValidUntil` si elle existe ; un autre résultat n'en accepte pas. Un dépassement donne `invalid_validity`. Cette borne de représentation est commune au site, à Convex et à la console ; elle ne fixe aucune durée médicale. La validation ne change pas l'outcome. |
| `signConsent` (mutation) | Tout membre actif de l'organisation pour lui-même | N'accepte que la version courante. Une signature active identique est renvoyée sans nouvelle ligne ; sinon le serveur ajoute une signature `site`. Il n'est pas possible de signer pour un autre membre. |
| `withdrawConsent` (mutation) | Tout membre actif pour lui-même ; un admin ou gestionnaire peut aussi retirer celui d'un passager qu'il gère | Date tous les consentements non retirés du passager dans l'organisation concernée. Sans ligne active, refuse par `consent_not_active`. |
| `getRiderReadiness` (query) | Le passager, un gestionnaire ou un administrateur autorisé ; sinon `null` | Renvoie les versions courantes, l'état d'aptitude et de consentement, `serverNow`, `canValidate` et le code qui bloquerait un lancement. `consent.active` est réservé à la version courante ; `consent.latestSigned` donne `{textVersion, signedAt}` pour la dernière signature non retirée, toutes versions, ou `null`. `machineId` choisit l'organisation de la machine et une machine absente, supprimée ou hors périmètre renvoie `null`. |

Pour un appel de gestion sur un autre passager, l'admin Anheart agit dans
l'organisation principale du passager, qui doit encore le compter comme membre
actif. L'admin d'organisation, le gestionnaire et le passager restent dans
l'organisation active de leur appel. `getRiderReadiness` suit la même règle
sans `machineId`; avec une machine, il suit l'organisation de cette machine.

`riderLaunchRefusal` dans `convex/lib/fitness.ts` ne consulte que la dernière
saisie : aucune saisie, une version de questionnaire différente, un outcome
autre que `fit` ou une saisie non validée donnent `rider_not_fit`, dans cet
ordre. Ensuite, `validUntil <= now` donne `fitness_expired`, puis l'absence de
consentement non retiré pour la version courante donne `consent_missing`.
Sinon le résultat est `null`.

Ce contrôle est appliqué au lancement depuis le site et à l'armement : le poll,
la confirmation du départ et la tâche de chaque minute relisent les mêmes faits.
`riderFitness` rend aussi `fitnessQuestionnaireVersion`, la version de la saisie
validée qui rend `fit` vrai, sinon `null`. Le roster expose ces seuls faits selon
[`roster` du contrat machine 1.6](../contracts/machine-api.json), sans réponses
ni notes de validation.

Le champ date du site a pour maximum le 1er janvier 2101. Une date choisie
donne la fin de journée locale, bornée à `2101-01-01T00:00:00Z` pour respecter
la même limite technique, indépendamment du fuseau du navigateur. La borne est
écrite deux fois, dans `lib/fitnessQuestionnaire.ts` et dans
`raspberry-pi/src/roster.py` : `lib/fitnessQuestionnaire.test.ts` les compare
quand le site ou Convex change, `raspberry-pi/tests/test_roster_fitness.py`
quand le code du Pi change.

Dans `getRiderReadiness`, `answers` et `notes` ne sortent que si l'appelant
gère le passager et n'est pas lui. Le passager voit l'outcome calculé, la
validité et l'état, mais jamais ses réponses ni les notes. Cette règle
s'applique aussi à l'admin qui consulte sa propre fiche. Aucun appel `console`
ne reçoit ces champs.

ANH-172 bloque encore la décision d'hébergement, la durée de conservation et
la purge ; aucune purge n'est codée ici. ANH-98 bloque le contenu définitif du
questionnaire et sa durée de validité. Le questionnaire actuel reste
provisoire et ce code ne fixe aucun critère médical.

### `medicalParameters.ts` et `medicalParametersStore.ts` (ANH-139)

| Fonction | Type et autorisation | Rôle |
|---|---|---|
| `medicalParameters.current` | query publique ; utilisateur accepté par `getCurrentUserOrThrow` | Renvoie `null` si le registre est vide, sinon les métadonnées publiques de la version courante : `version`, `issuedAt`, `signedBy`, `zoneCeilingFraction`, `minRiderAge` et `hrMaxFormula`. |
| `medicalParameters.registerVersion` | action interne ; opérateur du déploiement via la CLI | Reçoit le contenu exact du fichier (`content`) et sa signature détachée base64 (`signatureBase64`), vérifie Ed25519 avec la copie de `raspberry-pi/config/medical.pub`, analyse le document et ses bornes, stocke le fichier, puis appelle `medicalParametersStore.insertVersion`. Si l'insertion échoue, supprime le fichier stocké. Renvoie la version inscrite. |
| `medicalParametersStore.insertVersion` | mutation interne | Refuse une version en double ou qui n'est pas supérieure à la version courante. Dans la même transaction, échoue les lancements auto expirés ; si un lancement attend encore, rend `{ refusal }` sans lever pour valider ces échecs. L'action `registerVersion` lève alors le refus et supprime le fichier stocké. Sinon, ajoute les champs validés et `registeredAt` à `medical_parameters_versions`, puis renvoie la version. |

`convex/lib/medicalParameters.ts` contient les fonctions partagées :
`parseMedicalDocument` valide le JSON strict et les bornes dérivées de
`raspberry-pi/src/medical.py`, `raspberry-pi/src/local_config.py` et
`raspberry-pi/src/training/motion.py` ;
`verifyMedicalParametersSignature` vérifie la signature des octets UTF-8
exacts ; `compareMedicalVersions` ordonne les trois composantes numériques ;
`currentMedicalParameters` choisit la plus grande version ;
`medicalParametersStatus` calcule le statut décrit en §2. Les calculs purs
`estimateHrMax` et `zoneCeilingBpm` sont dans `lib/medicalParameters.ts`.

### `users.ts`

| Fonction | Autorisation | Rôle |
|---|---|---|
| `getOrCreateUser` (mutation) | connecté | Compatibilité historique ; aucun appel depuis l'accueil. Refuse de créer une seconde fiche lorsqu'une adresse correspond déjà à un compte ou à une invitation. Les nouveaux parcours passent par le webhook. |
| `getCurrentUser` (query) | - | Le compte courant ou `null`, avec `role` (rôle de l'appel : `admin`, `org_admin`, `gestionnaire`, `user`) et `organization` (`{_id, name, slug}`, ou `null` si le serveur n'accepte aucune organisation pour l'appel). Trois champs servent au site : `organizationAccess` (`granted` ou la raison du refus, voir ci-dessus), `organizationClaim` (l'`org_id` du jeton, accepté ou non, `null` sans revendication : le site le compare à l'organisation active de Clerk pour ne rien afficher tant qu'un changement d'organisation n'a pas atteint le serveur) et `rolesManagedInClerk` (vrai dès que `ANHEART_ORG_ID` est définie). |
| `updateUserRole` | admin Anheart, pendant la transition seulement | Change le rôle d'un membre de son organisation. Refuse dès que `ANHEART_ORG_ID` est définie. |
| `updateUserProfile` | connecté | Prénom, nom, langue de soi-même. |
| `listUsers` | connecté | admin Anheart : tous (ou ceux d'un gestionnaire) ; admin d'organisation : les membres actifs de son organisation ; gestionnaire : ses patients dans son organisation ; user : lui-même. Filtre `role` optionnel. `role` est le rôle tenu dans l'organisation de l'appelant. |
| `createPatient` (action) | admin, admin d'organisation, gestionnaire | Prépare puis envoie une invitation Clerk dans l'organisation de l'appelant. Retourne l'identifiant d'invitation, l'adresse et `status: sent`. Lie les gestionnaires autorisés après acceptation. Un membre déjà actif de cette organisation est refusé sans divulgation de nom. |
| `updatePatient` | admin, gestionnaire du patient | Modifie un patient. |
| `getUserById` | `canAccessUser` | Profil, y compris `hrMax`, `birthYear` et `effectiveHrMax`. |
| `deleteUser` | admin ; gestionnaire pour ses patients seulement | Retrait de l'organisation de l'appelant, ou suppression partout pour l'admin Anheart (voir [§3](#3-règles-dautorisation)). Pas soi-même. |
| `linkPatientToClerk` | connecté, e-mail vérifié | Lie un patient pré-créé (`clerkId` vide) au compte Clerk, uniquement si l'e-mail **vérifié** de l'appelant est celui du dossier (voir [§3](#3-règles-dautorisation)). **Aucune page ne l'appelle aujourd'hui.** |
| `assignGestionnaireToUser` / `removeGestionnaireFromUser` | admin ; un gestionnaire pour lui-même | Lien patient ↔ gestionnaire, dans l'organisation de l'appelant ; le patient et le gestionnaire doivent tous deux en être membres actifs, avec ces rôles. Pour l'admin Anheart, le lien se crée dans l'organisation principale du patient. |
| `listGestionnaires` | admin | Les gestionnaires (tous pour l'admin Anheart, ceux de son organisation pour un admin d'organisation), avec leurs nombres de machines (machines supprimées non comptées) et de patients. `[]` pour tout autre rôle. Option `organizationId` : les gestionnaires de cette organisation seulement, liens comptés dans celle-ci (le formulaire de machine la passe) ; `[]` pour un admin d'organisation qui en nomme une autre que la sienne. |
| `assignPatientsToGestionnaire` | admin (`requireGestionnaireAdmin`) | Fixe la liste exacte des patients d'**un gestionnaire**, **dans une organisation** (celle de l'appelant ; pour l'admin Anheart, l'organisation principale du gestionnaire) : compare la liste demandée à ses lignes `user_gestionnaires` de cette organisation, insère les liens manquants et supprime ceux qui ne sont plus demandés. Un lien déjà présent n'est pas réécrit (il garde son auteur et sa date), et la même liste envoyée deux fois n'écrit rien. Seules les lignes de ce gestionnaire dans cette organisation sont lues et écrites : ses patients d'une autre organisation ne bougent pas. Seul un patient actif de cette organisation est lié ; tout autre identifiant (compte inconnu, patient d'une autre organisation, compte qui n'est pas un patient) est laissé de côté, avec la même réponse dans les trois cas. Un identifiant répété ne crée qu'un lien. Retourne `{added, removed}` : ce qui a été écrit. Une mutation Convex est une transaction sérialisable : deux appels concurrents sur le même gestionnaire s'appliquent l'un après l'autre, et la liste du dernier s'applique en entier. |
| `getPatientsForGestionnaire`, `getGestionnairesForPatient` | admin / gestionnaire concerné | Lectures. |

### `organizations.ts`

| Fonction | Autorisation | Rôle |
|---|---|---|
| `listOrganizations` (query) | admin Anheart | Les organisations connues du serveur et non supprimées dans Clerk, triées par nom : celles où l'admin Anheart peut créer une machine. `[]` pour tout autre rôle. |

### `dashboard.ts` (compteurs du tableau de bord, ANH-159)

| Fonction | Autorisation | Rôle |
|---|---|---|
| `counters` (query) | connecté | Les chiffres des cartes de la première page du site. Chaque chiffre compte dans ce que l'appelant peut déjà lister ailleurs, jamais au-delà. `members` : les comptes membres **actifs**, `total` (chaque compte une fois) et par rôle (`admin`, `gestionnaire`, `user` : les comptes qui tiennent ce rôle dans au moins une des appartenances comptées). Pour un admin d'organisation, dans la sienne : la somme des rôles est `total`. Pour l'admin Anheart, dans toutes (Anheart comprise) : un compte membre de deux organisations compte une fois dans `total` et une fois dans chaque rôle qu'il y tient, donc la somme des rôles peut dépasser `total` ; `listUsers` lui liste en plus les comptes sans appartenance active, et `total` peut être inférieur au nombre de comptes que liste sa page Utilisateurs. Calculé sur les appartenances déjà lues, sans lecture de plus. `null` pour un gestionnaire ou un patient. `patients` : pour un gestionnaire, ses patients encore patients actifs de son organisation, comme la page Patients les liste ; `null` sinon. `machines` : `total`, les machines non supprimées que l'appelant liste (`listMachines`), et `signals`, le statut (`online` ou `in_session`) et `lastHeartbeat` de chacune de celles que leur fiche dit connectées ; `null` pour un patient. `sessions` : `active` et `pending`, les séances que l'appelant peut ouvrir (`canAccessSession` : toutes pour l'admin Anheart, celles de l'organisation pour son admin, celles de ses machines ou qu'il pratique pour un gestionnaire, les siennes pour un patient). `serverNow` : l'heure du serveur dans la réponse. |

**Machines connectées.** Le serveur ne décide pas qu'une machine est en ligne :
sa fiche garde `online` ou `in_session` jusqu'au passage de la tâche
`checkOfflineMachines` (jusqu'à 2,5 min après le dernier signal), et une query
qui ne lit que des données inchangées ne se relance pas quand le temps passe.
`counters` renvoie donc le dernier signal de chaque machine que sa fiche dit
connectée, avec `serverNow`, et le site compte celles dont le signal a moins
de 90 s, revu chaque seconde sur l'horloge du serveur, comme il affiche leur
badge ([tableau-de-bord.md §6](tableau-de-bord.md#fraîcheur-recalculée-à-lhorloge)).
Une machine dont la fiche dit `offline` n'est jamais comptée.

**Coût.** Chaque chiffre est lu par un index, jamais par le parcours d'une
table entière : `memberships.by_active_and_organization`,
`sessions.by_status_and_organization`, `machines.by_organization` (admin
d'organisation) ou `machines.by_is_deleted` (admin Anheart, machines jamais
supprimées ou restaurées), `machine_gestionnaires.by_gestionnaire` et
`user_gestionnaires.by_gestionnaire` (gestionnaire). Un appel lit les lignes
qu'il compte (tous les membres actifs pour l'admin Anheart, ceux d'une
organisation pour son admin, les machines et les séances actives ou en attente
de son périmètre), plus quelques-unes qu'il écarte : les machines supprimées
de l'organisation pour son admin, les séances ouvertes de toute
l'organisation pour un gestionnaire ou un patient.

Mesuré par un test, `convex/dashboard.cost.test.ts` (ANH-226), et non sur un
déploiement : `convex-test` compte en mémoire les documents, les plages
d'index et les octets que lit un appel, face aux limites de Convex pour un
appel (32 000 documents, 16 Mio, 4 096 plages). Deux jeux : « aujourd'hui »,
Anheart et 3 centres de 2 machines et 40 comptes (2 admins, 3 gestionnaires,
35 patients), 2 séances ouvertes ; « cible », Anheart et 20 centres de
5 machines et 150 comptes (2, 8, 140), 20 séances ouvertes, plus des lignes
qu'aucun chiffre ne compte : 500 séances terminées, 10 machines supprimées,
200 appartenances inactives, 1 000 heartbeats.

| Appelant | « aujourd'hui » | « cible » |
|---|---|---|
| admin Anheart | 131 documents, 7 plages, 38 554 octets | 3 123 documents (9,8 % de la limite), 7 plages (0,2 %), 883 184 octets (5,3 %) |
| admin du centre 1 | 45 documents, 6 plages, 13 230 octets | 159 documents, 6 plages, 45 571 octets |
| gestionnaire du centre 1 | 29 documents, 19 plages, 8 494 octets | 41 documents, 25 plages, 11 621 octets |
| patient du centre 1 | 3 documents, 4 plages, 985 octets | 3 documents, 4 plages, 985 octets |

Pour l'admin Anheart, un appel lit exactement 2 documents pour l'appelant
(son compte, son organisation), plus les appartenances actives, les machines
non supprimées et les séances ouvertes (« cible » : 2 + 3 001 + 100 + 20),
en 7 plages quel que soit le volume. Le test l'affirme. Il affirme aussi que
des séances terminées, des machines supprimées, des appartenances inactives
ou des heartbeats en plus ne changent rien à ce que l'appel lit. Enfin, il
affirme que l'appel d'un admin, d'un gestionnaire ou d'un patient d'un centre
ne bouge pas quand un autre centre grossit. La marge est mince en documents :
10 % de la limite sont atteints vers 3 080 appartenances actives (à
100 machines et 20 séances ouvertes), la limite elle-même vers 31 900.

La query se relance à chaque écriture d'une ligne qu'elle a lue ou qui entre
dans ses plages. Pour l'admin Anheart, ce sont toute machine non supprimée,
toute séance active ou en attente, toute appartenance active, ainsi que son
compte et son organisation. Chaque heartbeat (toutes les 10 s par machine
allumée) écrit deux fois la machine : la route `POST /api/machine/heartbeat`
appelle `machines.recordHeartbeat`, puis `training.updateLive`, car la console
envoie `live` à chaque heartbeat. Cela fait une ou deux relances, selon que
Convex relance la query entre les deux écritures ou après la seconde.
D'autres écritures la relancent aussi :

- les tâches de chaque minute : `checkOfflineMachines` quand une machine se
  tait, `interruptSilentSessions`, `sweepPendingSessions` ;
- la vie d'une séance : `launchAutoSession`, `requestStop`,
  `markTrainingStarted`, `registerLocalSession`, `endTrainingSession`, et le
  heartbeat qui rend active une séance interrompue ;
- celle d'une machine : `createMachine`, `updateMachine`, `deleteMachine`,
  `restoreMachine`, `syncProfiles` quand la console pousse de nouveaux
  programmes ;
- les appartenances : le webhook Clerk (`clerkWebhook.applyEvent`),
  `users.getOrCreateUser`, `updateUserRole`, `deleteUser`,
  `patientInvitations.prepare` ;
- l'inscription d'une version des paramètres médicaux
  (`medicalParametersStore.insertVersion`), qui passe en échec les
  lancements en attente déjà expirés ;
- la vérification des fichiers d'un enregistrement (`recordStorage`), qui
  écrit l'état de l'enregistrement sur la séance : seulement pour une séance
  encore active ou en attente, la plupart arrivant après la fin.

Une ligne de `machine_heartbeats`, de télémétrie ou d'événements ne la relance
pas.

Volume pour un onglet ouvert de l'admin Anheart, au jeu « cible », les
100 machines allumées : 100 × 6 heartbeats par minute font 600 heartbeats,
donc 600 à 1 200 relances par minute, 36 000 à 72 000 par heure. À
3 123 documents et 883 184 octets par appel, cela fait 112 à 225 millions de
documents et 31,8 à 63,6 Go lus par heure. Au jeu « aujourd'hui »
(6 machines, 131 documents, 38 554 octets par appel) : 2 160 à 4 320
relances, 0,28 à 0,57 million de documents et 83 à 167 Mo par heure.

Décision (ANH-226) : au jeu « cible », un appel de l'admin Anheart reste sous
10 % des limites de documents (9,8 %) et d'octets (5,3 %). Le composant
d'agrégation de Convex (`@convex-dev/aggregate`) n'est donc pas ajouté. Il ne
supprimerait pas les relances, pour deux raisons. La carte des machines a
besoin du dernier signal de chaque machine connectée : la query lit donc les
machines, et chaque heartbeat la relance. Et le nombre de comptes distincts
n'est pas une simple somme : un agrégat des appartenances compterait deux
fois un compte membre de deux organisations. Le volume horaire vient des
appartenances, 3 001 des 3 123 documents relus à chaque heartbeat. Ni
composant d'agrégation ni seconde query ne sont ajoutés maintenant.

Méthode : la mesure est faite en mémoire par `convex-test`, sans aucun
déploiement. Les métriques du déploiement de développement n'ont pas pu être
lues en lecture seule depuis le poste de travail : l'outil Convex refuse ses
statistiques dans ce mode d'accès, et ce déploiement ne contient que quelques
lignes de démonstration. Le nombre exact de relances par heartbeat (une ou
deux) ne se mesure que sur un déploiement.

Ce qui ferait changer d'avis : un appel de l'admin Anheart au-dessus de 10 %
des limites d'un appel (vers 3 080 appartenances actives, à 100 machines et
20 séances ouvertes), ou un volume relu par onglet ouvert qui devient gênant
pour le forfait Convex (au jeu « cible » : 31,8 à 63,6 Go par heure). Deux
leviers, non faits ici :

- compter `members` dans une query à part, qu'aucun heartbeat ne relance :
  au jeu « cible », environ 25 fois moins de documents relus par heartbeat
  (122 au lieu de 3 123) ;
- une table légère des signaux des machines (un changement de schéma), pour
  que la carte ne relise pas les fiches complètes des machines.

### `machines.ts`

| Fonction | Autorisation | Rôle |
|---|---|---|
| `createMachine` | admin Anheart | Crée la machine, statut `offline`, dans l'organisation `organizationId` (par défaut celle de l'admin) ; refusée pour une organisation inconnue ou supprimée dans Clerk. Retourne `{machineId, apiKey}` : la clé `anh1.<sélecteur>.<secret>` **n'est visible qu'à ce moment**. Elle est la première ligne de la machine dans `machine_api_keys`, sans expiration. Avec `keyless: true` (ANH-115), aucune clé : `apiKey` vaut `null` et la console reçoit la sienne par un code d'appairage (`pairingCodes.issuePairingCode`) ; sont audités `machine.created`, et `machine_gestionnaires.set` quand des gestionnaires sont assignés, jamais `machine_key.created`. |
| `getMachine`, `listMachines` | admin ; gestionnaire (ses machines) | Lecture. `listMachines` renvoie `[]` à un `user`. Option `includeDeleted` pour l'admin. `getMachine` renvoie aussi `organizationId`, `softwareVersion`, `contractVersion`, `lastVersionSeenAt`, `medicalParametersVersion`, `medicalParametersStatus` et `medicalParametersReferenceVersion` (voir §2, `machines`). Les deux renvoient `serverNow`, l'heure du serveur dans la réponse, sur laquelle le site vieillit `lastHeartbeat` ([tableau-de-bord.md §6](tableau-de-bord.md#fraîcheur-recalculée-à-lhorloge)). |
| `updateMachine` | admin, gestionnaire de la machine | Nom, lieu. |
| `deleteMachine` | admin, gestionnaire de la machine | Suppression douce. Refusée s'il y a une séance `active` ou `pending`. |
| `restoreMachine` | admin Anheart | Annule la suppression. |
| `assignMachineToGestionnaires` | admin | Fixe la liste complète des gestionnaires d'**une machine**, pris dans l'organisation de la machine ; le premier gardé est propriétaire. N'écrit que la différence : un gestionnaire qui reste garde sa ligne (auteur, date ; son `isOwner` suit la nouvelle première place), un identifiant répété ne fait qu'une ligne, et une seconde ligne laissée pour un même gestionnaire est supprimée (ANH-194). `createMachine` applique la même règle à la création. |
| `setGestionnaireMachines` | admin (`requireGestionnaireAdmin`) | Fixe la liste exacte des machines d'**un gestionnaire**, **dans une organisation** (celle de l'appelant ; pour l'admin Anheart, l'organisation principale du gestionnaire) : compare la liste demandée à ses lignes `machine_gestionnaires` de cette organisation, insère les liens manquants (`isOwner: false`, dans cette organisation) et supprime ceux qui ne sont plus demandés. Seules les lignes de ce gestionnaire dans cette organisation sont utilisées pour la décision et écrites : les liens des autres gestionnaires ne bougent pas, ce que le gestionnaire gère dans une autre organisation non plus, liens orphelins compris, et un lien existant vers une machine présente n'est pas modifié. Un lien de ce gestionnaire, dans l'organisation sur laquelle porte la décision, dont la machine est absente de la table, est supprimé au premier enregistrement de sa liste, que son identifiant soit nommé ou non dans `machineIds`, sans erreur (ANH-232). Le lien vers une machine supprimée logiquement (`isDeleted`) reste hors de la décision : il est gardé, nommé ou non (ANH-194). Une machine non liée à ce gestionnaire dans cette organisation, inconnue, supprimée ou d'une autre organisation, fait refuser l'appel (`machine_not_found`) sans rien écrire. Retourne `{added, removed}` pour les seules machines que la page montre : un lien orphelin retiré n'y est pas compté. L'audit `gestionnaire_machines.set` liste dans `details.removed` tous les identifiants dont une ligne a été supprimée, orphelins compris ; une entrée est écrite dès qu'une ligne est insérée ou supprimée, même pour un nettoyage d'orphelin seul qui rend `{added: 0, removed: 0}`. |
| `assignGestionnaireToMachine` / `removeGestionnaireFromMachine` | admin ; gestionnaire de la machine | Lien machine ↔ gestionnaire. Le gestionnaire doit être membre actif de l'organisation de la machine. |
| `getRecentHeartbeats`, `getGestionnairesForMachine`, `getMachinesForGestionnaire` | accès à la machine / admin | Lectures. `getMachinesForGestionnaire` renvoie aussi `serverNow` et laisse de côté les machines supprimées. `getMachine` liste le propriétaire en tête de ses gestionnaires. |
| `recordHeartbeat` | mutation interne, appelée par la route HTTP | Enregistre la version médicale bien formée annoncée par le Pi dans `machines.medicalParametersVersion` ; garde `null` comme annonce explicite de paramètres non signés. Les réponses calculent ensuite son statut face à la version courante. |

`regenerateApiKey` (« Régénérer la clé », ouverte aussi au gestionnaire de la
machine) est retirée par ANH-165 : les clés se créent et se révoquent par
`machineKeys.ts`, réservé aux admins.

### `machineKeys.ts` (clés des machines, ANH-165)

Les clés sont aux admins : l'admin Anheart pour toute machine, l'admin d'une
organisation pour les machines de son organisation. Un gestionnaire, même de
la machine, n'y a pas accès. Chaque écriture prend un jeton de la limite du
compte (`limitUser`, ANH-166) avant tout le reste.

| Fonction | Autorisation | Rôle |
|---|---|---|
| `listMachineKeys` | admin Anheart ; admin de l'organisation de la machine | Toutes les clés non révoquées d'abord, les plus récentes en tête. Les clés révoquées les plus récentes complètent jusqu'à 50 lignes au total, par une lecture bornée ; aucune clé non révoquée n'est coupée, même au-delà de 50. Chaque ligne donne `_id`, `prefix`, `state`, `createdAt`, `createdByName` (`null` sans auteur), `lastUsedAt`, `expiresAt`, `revokedAt` (`null` quand absents). `state` vaut `active`, `replaced` (encore valide pendant le chevauchement), `expired` ou `revoked`, à l'heure du serveur : une fiche ouverte voit « Révoquée » une fois la tâche passée, ou « Expirée » lors d'une lecture avant cette révocation. Jamais la clé, son sélecteur ni son vérificateur. `[]` pour tout autre rôle, pour une machine inconnue ou d'une autre organisation ; machine supprimée : admin Anheart seul. |
| `createMachineKey` | idem | `{machineId, overlapMinutes?, lifetimeMinutes?}` → `{keyId, apiKey, prefix}`. La clé en clair `apiKey` n'est visible **qu'à ce moment**. Chaque clé encore valide de la machine le reste pendant le chevauchement `overlapMinutes` (24 h par défaut ; nombre entier de minutes de 0 à 10 080, soit 7 jours), puis elle n'ouvre plus rien et la tâche la révoque ; avec 0, elles sont révoquées aussitôt. Une clé qui expirait avant la fin du chevauchement garde son expiration ; une clé déjà expirée est laissée à la tâche. `lifetimeMinutes` (nombre entier de minutes, d'une heure à dix ans) fait expirer la nouvelle clé autant de minutes après sa création, comptées sur l'horloge du serveur : le site envoie une durée, jamais une date ; absent, elle n'expire pas. Refus : `not_authorized` (gestionnaire, patient), `machine_not_found` (machine inconnue, supprimée ou d'une autre organisation : même réponse), `invalid_key_overlap`, `invalid_key_expiry` ; rien n'est écrit. |
| `revokeMachineKey` | idem | `{keyId}` : la clé n'ouvre plus rien dès la requête suivante (`revokedAt`, `revokedBy`). Une clé déjà révoquée reste telle quelle. La clé d'une machine supprimée peut être révoquée. Refus : `not_authorized`, `machine_key_not_found` (clé inconnue, ou d'une machine d'une autre organisation ou disparue : même réponse). |

Révoquer la clé qui en a remplacé une autre ne prolonge pas celle-ci : elle
reste `replaced` et expire à la fin de son chevauchement. Pour garder la
machine reliée, créer une nouvelle clé.

### `machinePairing.ts` et `pairingCodes.ts` (codes d'appairage, ANH-115)

Un code donne une clé : il est aux mêmes admins que les clés. Le tirage et le
hachage sont dans `pairingCodes.ts` (Node, pour scrypt), les lignes et la
réclamation dans `machinePairing.ts`, les règles dans
[`convex/lib/machinePairing.ts`](../convex/lib/machinePairing.ts).

| Fonction | Autorisation | Rôle |
|---|---|---|
| `pairingCodes.issuePairingCode` | admin Anheart ; admin de l'organisation de la machine | Action. `{machineId}` → `{code, expiresAt, serverNow}`. Le code `XXXX-XXXX` (8 caractères de l'alphabet de Crockford, 40 bits) n'est visible **qu'à ce moment** ; valable 30 minutes, il remplace le code ouvert de la machine. Refus, rien n'étant écrit : `not_authorized`, `machine_not_found` (machine inconnue, supprimée, sans organisation ou d'une autre organisation), `pairing_serial_missing` (le registre ne nomme aucun numéro de série du Pi, ou un qu'une console ne peut pas envoyer), `pairing_serial_in_use` (une autre machine a un code ouvert pour ce numéro). |
| `machinePairing.revokePairingCode` | idem | `{machineId}` : le code ouvert de la machine ne sert plus. Sans code ouvert, rien n'est écrit. |
| `machinePairing.pairingState` | idem ; `null` pour tout autre rôle | `{machineId}` → `{createdAt, expiresAt, createdByName, serverNow}` du code que la machine peut faire réclamer maintenant, ou `null` ; `serverNow`, l'horloge du serveur, pour que le site compte le temps qui reste sans se fier à la sienne. Jamais le code, son sel ni son empreinte. |

Fonctions internes : `prepareIssue` (la limite d'écriture du compte, son
droit et le numéro de série, avant le tirage), `storeIssuedCode` (les mêmes
contrôles de nouveau, puis la ligne), `pairingCandidates` (les codes ouverts
d'un numéro de série, avec ce qui les vérifie), `pairingCodes.verifyPairing`
(le verdict) et `claimPairing` (son application, une transaction).

Fonctions internes :

- `recordKeyUse` : écrit `lastUsedAt` si la dernière écriture a une minute ou
  plus ; appelée par les routes machine après l'authentification (§6).
- `revokeExpiredKeys` : la tâche `revoke-expired-machine-keys` (§7).
- `createKeyByOperator`, `revokeKeyByOperator` : `createMachineKey` et
  `revokeMachineKey` sans compte, pour qui opère le déploiement avec sa clé de
  déploiement (mise en service, essai de la rotation, tableau de bord hors
  d'atteinte). La clé créée n'a pas d'auteur ; elle est imprimée une fois, dans
  le terminal de la commande ([secrets.md, 3.1](secrets.md#31-clé-de-la-machine)).

### `consoleAccess.ts` et `consoleCodes.ts` (la console : opérateurs et tablettes, ANH-152)

Les opérateurs et les tablettes d'une machine sont aux admins : l'admin
Anheart pour toute machine, l'admin d'une organisation pour les machines de
son organisation. Un gestionnaire, même de la machine, n'y a pas accès. Le
code, lui, est à l'opérateur : il le choisit sur le site pour son propre
compte, et personne d'autre ne peut ni le poser ni le lire, l'admin compris.
Chaque écriture prend un jeton de la limite du compte (`limitUser`) avant
tout le reste.

| Fonction | Autorisation | Rôle |
|---|---|---|
| `listConsoleAccess` | admin Anheart ; admin de l'organisation de la machine | `{operators, candidates, devices}` : chaque opérateur (`userId`, `name`, `enabled`, `eligible`, `codeSet`, `enabledAt`, `disabledAt`, `codeSetAt`, `trainedAt`), `eligible` faux pour un compte qui n'est plus admin ni gestionnaire actif de l'organisation (la console ne le liste plus) ; les membres admins et gestionnaires actifs qui ne sont pas activés ; chaque tablette (`_id`, `name`, `prefix`, `createdAt`, `createdByName`, `revokedAt`). Jamais un code, son haché ni un jeton. `null` pour tout autre rôle, une machine inconnue, supprimée ou d'une autre organisation. |
| `enableOperator` | idem | `{machineId, userId}`. Le membre doit être admin ou gestionnaire actif de l'organisation de la machine (sinon `operator_not_eligible`) ; au plus 100 opérateurs activés par machine (`too_many_operators`). Le code qu'il a déjà posé pour une autre machine de l'organisation est repris : il peut se connecter dès la synchronisation suivante ; sinon il doit d'abord le choisir. Activer un opérateur activé ne change rien. Refus : `not_authorized`, `machine_not_found` (machine inconnue, supprimée ou d'une autre organisation : même réponse). |
| `disableOperator` | idem | `{machineId, userId}` : `disabledAt`, `disabledBy`. À la synchronisation suivante au repos, l'opérateur ne peut plus se connecter à cette console et sa session y prend fin. Refus : `not_authorized`, `machine_not_found`, `machine_operator_not_found`. |
| `createDevice` | idem | `{machineId, name}` → `{deviceId, token, prefix}`. Le jeton en clair n'est visible **qu'à ce moment** ; il se tape une fois sur la tablette (page de la console, carte Accès). Au plus 20 tablettes non révoquées (`too_many_devices`), un nom de 1 à 100 caractères (`invalid_device_name`). |
| `revokeDevice` | idem | `{deviceId}` : `revokedAt`, `revokedBy`. La tablette n'ouvre plus rien à la synchronisation suivante, ses sessions prennent fin. Une tablette révoquée reste telle quelle. Refus : `not_authorized`, `machine_device_not_found`. |
| `listMyOperatorMachines` | tout compte connecté, pour lui-même | Les machines de son organisation où il est opérateur activé, avec `codeSet` et `codeSetAt`. Jamais le haché. |
| `consoleCodes.setMyOperatorCode` (action) | l'opérateur, pour lui-même | `{code}` : 6 à 12 chiffres, ni un même chiffre répété ni une suite qui monte ou qui descend (`invalid_operator_code`). Vérifie d'abord la limite du compte et qu'il est opérateur activé quelque part dans son organisation (`operator_not_enabled`), puis hache le code avec scrypt (`node:crypto`, runtime Node : le runtime par défaut n'a pas de haché lent) et le pose sur toutes ses lignes de l'organisation, activées ou non. Le code n'est ni stocké, ni journalisé, ni renvoyé ; l'audit (`machine_operator.code_set`) ne porte que le nombre de lignes. |

Fonctions internes : `prepareOperatorCode` (la limite et le droit, avant le
hachage), `storeOperatorCode` (le haché sur les lignes, audité),
`operatorList` (le texte signé de la route, §6).

Pourquoi l'opérateur choisit son code, et pas l'admin : un code que l'admin
poserait ou verrait serait connu de deux personnes, et l'attestation de
l'arrêt d'urgence, l'acquittement d'un verdict ou la confirmation d'une
personne à bord n'identifieraient plus celui qui les a faits. L'admin décide
qui est habilité ; la personne habilitée décide de son secret. Un code oublié
se remplace par l'opérateur lui-même, connecté au site.

### `sessions.ts` (lectures seulement)

Aucune fonction de ce module ne crée, ne démarre ni ne termine une séance. Une
séance naît de `training.launchAutoSession` (lancement depuis le site) ou de
`registerLocalSession` (séance démarrée à la machine), et se termine par les
routes d'entraînement.

| Fonction | Autorisation | Rôle |
|---|---|---|
| `getSession` | pratiquant ou accès machine | Détail avec patient et machine. |
| `listSessions` | connecté | Les `limit` (50 par défaut et au plus, 1 au moins : une valeur hors de ces bornes y est ramenée, une fraction arrondie à l'entier inférieur, NaN pris pour la valeur par défaut) séances les plus récentes que l'appelant peut lire, avec les filtres facultatifs `status` (`pending`, `active`, `interrupted`, `completed` ou `failed`), `machineId`, `userId`. Retourne `kind` et `origin`. Pour les listes courtes du site (accueil, fiche patient, fiche utilisateur). |
| `listSessionsPaginated` | connecté | Les mêmes séances, avec les mêmes filtres, **page par page** (`paginationOpts`, pour `usePaginatedQuery`). Page Sessions (un statut par onglet) et page Rapports (`status: "completed"`). |
| `getActiveSessionForMachine` | accès machine | Séance `active` (une séance `interrupted` n'en est pas une). |

**Les droits avant la limite (ANH-158, ANH-227).** Les listes appliquent
les mêmes droits : qui peut lire quelles séances fait partie des plages et
filtres lus avant de couper la limite ou la page. Une page de 50 contient donc
en général 50 séances que l'appelant peut lire, jamais les 50 dernières de la
base filtrées après coup. Elle peut en contenir moins, et même aucune sans
que la liste soit finie : à la fin de la liste, quand le serveur demande de
couper une page qui lit trop, quand des séances arrivent ou changent pendant
la lecture, ou quand le second contrôle décrit plus bas en retire une. Le
site propose la suite d'après le statut de la liste, pas d'après la taille
d'une page, et n'écrit « aucune séance » qu'une fois la liste finie. Avant ce
ticket, une séance d'un patient ou d'un gestionnaire pouvait manquer à sa
liste parce que des séances plus récentes d'autres personnes remplissaient
la page.

| Appelant | Ce qu'il lit | Index lu |
|---|---|---|
| admin Anheart | toutes les séances, de toutes les organisations | `by_started` (ou `by_status_and_started` avec un statut) |
| admin d'organisation | les séances de son organisation | `by_organization_and_started` (ou `by_organization_and_status_and_started`) |
| gestionnaire | dans son organisation, celles des machines qu'il gère (`machine_gestionnaires`, machines de cette organisation) et celles dont il est le pratiquant | listes courtes sans filtre machine/pratiquant : fusion des plages par machine et pratiquant ci-dessous ; page : même index que l'admin d'organisation, avec ce filtre dans la requête |
| user | dans son organisation, celles dont il est le pratiquant | `by_user_and_started` |

Avec `machineId`, la requête lit `by_machine_and_started` ; avec `userId`,
`by_user_and_started` ; les droits ci-dessus s'appliquent de la même façon.
L'ordre est toujours le début de la séance (`startedAt`) du plus récent au plus
ancien, puis la date d'écriture pour deux séances commencées au même instant.
Chaque séance de la page est encore passée par `canAccessSession`, la règle de
toutes les autres lectures d'une séance ([§3](#les-règles)) : le filtre de la
requête est cette même règle, donc ce contrôle n'enlève rien tant que les deux
s'accordent ; s'ils divergeaient, une séance serait omise plutôt que montrée.
Une séance sans organisation (antérieure à la migration) n'est lue que par
l'admin Anheart. Une séance dont la machine n'existe plus n'est lue que par
l'admin Anheart et par son pratiquant : `canAccessSession` donne la séance à
son pratiquant avant de regarder la machine. Aucune mutation ne produit cet
état (une machine n'est supprimée qu'en douceur), et `getSession` échoue sur
une telle séance pour tout le monde, comme avant ce ticket.

**Les listes courtes du gestionnaire (ANH-227).** Sans `machineId` ni `userId`,
`listSessions` fusionne une source par
machine gérée dans son organisation, plus une source pour les séances dont
il est le pratiquant. Chaque source lit au plus `limit` séances (50 par défaut et au plus), du plus récent au
plus ancien. L'organisation et, si demandé, le statut sont dans l'index :

| Source | Sans statut | Avec statut |
|---|---|---|
| une machine gérée | `by_organization_and_machine_and_started` | `by_organization_and_machine_and_status_and_started` |
| le gestionnaire pratiquant | `by_organization_and_user_and_started` | `by_organization_and_user_and_status_and_started` |

L'union retire les doublons par identifiant (une séance sur sa machine dont
il est aussi le pratiquant), trie par `startedAt` décroissant puis date
d'écriture décroissante, et conserve les `limit` premières. La borne de
lecture des séances est **(nombre de machines gérées + 1) × limit**, à laquelle
s'ajoutent les liens `machine_gestionnaires`, les machines, puis le second
contrôle d'accès et les noms des lignes retournées. Les séances sans
organisation ou d'une autre organisation sur une machine gérée sont exclues
par la plage d'index et ne sont pas parcourues. Le résultat et les droits
restent les mêmes. Dans le pire cas, un gestionnaire sans machine de son
centre et sans séance pratiquée reçoit donc une liste vide sans parcourir
l'historique du centre, même s'il est lié à une machine d'une autre organisation.

**Les pages (ANH-227).** `listSessionsPaginated` conserve une seule plage et la
pagination native Convex, avec ses pages contiguës et ses curseurs. Pour tous
les appelants, le serveur impose `maximumRowsRead: 1000` au plus ; une valeur
client entière d'au moins 1 et inférieure au plafond est conservée (une décimale
est tronquée) ; une valeur absente, inférieure à 1, non finie ou supérieure donne 1000.
Ce plafond compte les séances parcourues avant le filtre des droits, pas
seulement celles affichées. À la limite, Convex retourne une page incomplète
(`SplitRequired`), un `splitCursor` et un `continueCursor` au point d'arrêt.
`usePaginatedQuery` coupe cette page et la suite reste accessible par
« Afficher plus ». Une page vide peut donc précéder la fin de la liste :
le site doit suivre le statut de pagination pour proposer la suite et afficher
l'état vide. Le gestionnaire sans séance visible parcourt encore l'historique
du centre au fil des pages, avec au plus 1000 séances parcourues par page,
plus les lectures d'autorisation et de noms.

**Les filtres explicites.** Avec `machineId` ou `userId`, les listes courtes
conservent leur requête actuelle sur une machine ou un pratiquant, y compris
pour le gestionnaire. Un filtre sur une machine ou un pratiquant que
l'appelant ne voit pas peut parcourir tout son historique sans résultat :
ce coût reste borné par l'historique de cette machine ou de ce pratiquant,
et non celui du centre. Le plafond des pages s'applique aussi à ces filtres ;
les listes courtes ainsi filtrées n'ont pas ce plafond. Aucun droit n'est modifié.

### `sessionReports.ts` (résumés de séance et historique, ANH-89)

Le résumé est une donnée de santé : il n'est lu que par ces deux fonctions,
sous les droits de sa séance, et rien de lui n'est écrit dans les journaux.

| Fonction | Autorisation | Rôle |
|---|---|---|
| `getSummary` | `canAccessSession` : pratiquant, accès à la machine dans l'organisation de la séance, admin Anheart | Le résumé de la séance (`provisional`, `computedAt`, `recordProblem`, `figures`), ou `null` pour une séance inconnue ou non lisible. Un lecteur reçoit `{ absent: "not_started" }` pour un entraînement terminé avant son départ sans résumé, `{ absent: "not_computed" }` pour toute autre absence de résumé. |
| `riderHistory` | connecté | Les séances terminées (`completed`, `failed`) d'entraînement d'un pratiquant que l'appelant peut lire, les plus récentes d'abord, 100 au plus, avec les chiffres clés de leur résumé (durée, temps en zone, zone, FC moyenne et max, g max de référence) ou `summary: null`. `notStarted` vaut vrai uniquement pour une séance terminée avant son départ sans résumé. `nauseaScore` porte la note de nausée du retour du passager (ANH-146), ou `null` sans retour. Ce sont les séances de `listSessions` pour ce pratiquant (`readableSessions` par statut, puis `canAccessSession` sur chacune) : un gestionnaire lit celles des machines qu'il gère, un pratiquant les siennes, une autre organisation rien. |

Fonctions internes : `summarizeTelemetry` et `summarizeRecord` (actions),
`telemetryInput`, `telemetryPage`, `verdictPage`, `recordInput` (queries),
`storeSummary` et `noteRecordProblem` (mutations). La table et les définitions
sont décrites [au §2](#session_summaries_v2--résumé-dune-séance-dentraînement-anh-89).

`summarizeRecord` ouvre et lit le manifeste, puis `ticks.csv`, puis
`events.jsonl`, l'un après l'autre. `no_session_ticks` et `summary_failed`
laissent les chiffres provisoires en place, avec le code dans
`recordProblem` ; sans provisoire, rien n'est écrit, et un final existant
reste intact. `summarizeTelemetry` signale les limites de lecture par
`telemetry_truncated` et `events_truncated`. Les deux sources ignorent les
tics ou points hors d'ordre avec `ticks_out_of_order` ; la règle de fin
n'est cherchée que sur le premier tic de fin ou son prédécesseur immédiat.

### `sessionFeedback.ts` (retour du passager, ANH-146)

Le retour est une donnée de santé : la table et ses règles sont
[au §2](#session_feedback--retour-du-passager-après-une-séance-anh-146).

| Fonction | Autorisation | Rôle |
|---|---|---|
| `getSessionFeedback` | `canAccessSession` | `{eligible, feedback, endedAt, editableUntil, canEdit}`, ou `null` pour une séance inconnue ou non lisible. `feedback` vaut `null` sans retour, sinon les deux notes, le ressenti, le texte, `submittedBy` et `submittedAt` (sans l'organisation). `editableUntil` (fin de la fenêtre) vaut `null` pour une séance non concernée ou non terminée. `canEdit` est vrai pour le seul passager d'une séance concernée et terminée : le site compare `editableUntil` à l'heure, la mutation tranche. |
| `submitSessionFeedback` | le passager de la séance | Donne ou modifie le retour (`submittedBy: "rider"`) ; limitée comme toute écriture d'un compte. Arguments libres (`v.any()`), vérifiés dans la fonction : un validateur d'arguments citerait l'appel reçu, texte libre compris, dans le refus et dans le journal du déploiement. Refus dans cet ordre : `session_not_found` (séance non lisible, ou identifiant qui n'en est pas un), `feedback_rider_only`, `feedback_not_eligible`, `feedback_session_not_ended`, `feedback_window_closed`, `feedback_invalid` (valeur hors échelle, clé en trop ou manquante). Écrit une ligne d'audit `session.feedback_submitted`, sans détail. |
| `exportFeedback` | `requireRole(admin, org_admin)` | Une page (100 lignes au plus, du plus récent au plus ancien) de `sessionId`, `organizationId`, `machineId`, `userId` (ou `null`), `startedAt`, `durationS`, `legTipMaxG` et `legTipMaxGRate` (pic de g et de variation de g à la pointe du pied, repris du résumé de la séance, `null` sans résumé), `nauseaScore`, `dizzinessScore`, `comfort`, `submittedBy`, `submittedAt`. Jamais de nom, d'adresse ni de texte libre. L'admin Anheart lit toutes les organisations, ou celle qu'il demande (`organizationId`) ; l'admin d'organisation la sienne, et une page vide s'il en demande une autre. |

Mutation interne : `storeMachineFeedback`, appelée par la route des
événements pour un événement `feedback` (contrat 1.7, [§6](#6-routes-http-machine-convexhttpts)).
Elle vérifie que la séance est de cette machine (`session_not_found`
sinon, identifiant illisible compris), la saisie (`invalid_request`,
« Malformed feedback »), puis la séance (`feedback_not_eligible`,
`feedback_session_not_ended`, `feedback_window_closed`), écrit la ligne
avec `submittedBy: "operator"` et une ligne d'audit dont l'acteur est la
machine, sans détail.

### `machineLogbook.ts` (carnet de bord, ANH-149)

Les entrées du serveur sont écrites par les mutations qui changent la machine
([`machine_logbook`](#machine_logbook--carnet-de-bord-des-machines-anh-149)) ;
ces fonctions lisent le carnet et y écrivent à la main.

| Fonction | Type | Qui | Effet |
|---|---|---|---|
| `list({machineId})` | query | qui a accès à la machine (`canAccessMachine`, dans son périmètre) : admin Anheart, admin d'organisation, gestionnaire de la machine ; autres : `null` ; patient : `not_authorized` | Les 500 entrées les plus récentes (`LOGBOOK_LIST_LIMIT`), de la plus récente à la plus ancienne, avec le nom de qui l'a écrite et l'URL de la pièce jointe ; les incidents qui ferment encore les séances programmées (`interventionsDue`) ; les types que l'appelant peut écrire (`writable`). |
| `addEntry({machineId, kind, summary, details?, at?, incidentId?, storageId?})` | mutation | admin Anheart (`intervention`, `calibration`, `part_replaced`, `note`) ; admin d'organisation de la machine (`note`) | Écrit l'entrée, `by` l'appelant. Refus : `logbook_kind_not_allowed` (un autre type, dont ceux du serveur), `invalid_logbook_entry` (bornes, date future, incident nommé par autre chose qu'une intervention), `logbook_incident_mismatch` (incident d'une autre machine), `invalid_logbook_file` (pièce jointe), `machine_not_found` (machine supprimée ou hors périmètre). Audit `logbook.entry_added` (cible la machine, détail `fields` = le type, jamais le texte). |
| `generateUploadUrl()` | mutation | admin Anheart, admin d'organisation | Une URL d'envoi vers Convex Storage. La pièce jointe est un PDF, un JPEG ou un PNG de 10 Mio au plus, envoyé depuis moins d'une heure, jointe à une seule entrée. |
| `interventionsDueCount({machineId})` | query interne | route `training/poll` | Le nombre de défauts variateur de la machine qui attendent leur intervention (`driveInterventionsDue`) : `drive_interventions_due` du poll, depuis le contrat 1.16. |

`list` donne à chaque lecteur le nom de qui a écrit une entrée (`byName`) :
une entrée écrite à la main engage son auteur, et le carnet le dit à qui le
lit. L'export du carnet (EX-5 : un CSV, et une vue à imprimer en PDF par le
navigateur, comme le rapport de séance) est fait par le site, pour l'admin
Anheart, à partir de `list` ([tableau-de-bord.md](tableau-de-bord.md#carte--carnet-de-bord-anh-149)) ;
il n'en garde que les identifiants : `by`, jamais `byName`.

Limites connues :

- une pièce jointe n'est pas liée à qui l'a envoyée : `addEntry` accepte
  l'identifiant de stockage de n'importe quel envoi frais et non joint. Ces
  identifiants ne se devinent pas, et ceux que le serveur tient déjà (un
  compte rendu, une fiche variateur) comptent comme joints ;
- un envoi jamais joint à une entrée reste dans Convex Storage : rien ne le
  nettoie, pas plus que les envois du registre (`machineRegistry.generateUploadUrl`)
  restés sans fiche ni revue.

### `incidents.ts` (registre des incidents, ANH-145)

Les incidents sont ouverts par le serveur
([`incidents`](#incidents--registre-des-incidents-anh-145)) ; ces fonctions
les lisent, les analysent et les closent. Un patient n'y a jamais accès
(`not_authorized`).

| Fonction | Type | Qui | Effet |
|---|---|---|---|
| `list` | query | admin Anheart (toutes organisations), admin d'organisation (la sienne), gestionnaire (ses machines) | Les incidents, du plus récent au plus ancien quel que soit leur statut, `INCIDENT_LIST_LIMIT` (1000) au plus, avec le nom de la machine et les textes d'analyse : ce que la page liste et ce que l'admin Anheart exporte en CSV. Pour un gestionnaire, les 1000 plus récents de chacune de ses machines (`by_machine`), puis les 1000 plus récents de tous, et seulement ceux de son organisation (`inScope`). |
| `get` | query | qui a accès à la machine, l'incident dans son périmètre (`inScope`, comme `canAccessSession`) | La fiche : l'incident, les noms de qui l'a analysé et clos, la séance (statut, dates, raison de fin, état de l'enregistrement) et ses événements à `INCIDENT_EVENT_WINDOW_MS` (60 s) au plus de l'instant de l'incident, `INCIDENT_EVENT_LIMIT` (200) au plus, si l'appelant peut lire la séance, et `canClose` (admin Anheart, incident non clos). `null` pour une machine qu'il n'atteint pas. |
| `analyze` | mutation | qui a accès à la machine | Écrit la cause (`analysis`) et l'action, rognées, de 1 à 2000 caractères chacune, et `analyzedBy` ; passe l'incident `analyzed`. Refusé sur un incident clos (`incident_closed`). Un incident `high` analysé ferme toujours les séances programmées. Audit `incident.analyzed`. |
| `close` | mutation | admin Anheart seulement | Écrit la cause et l'action (mêmes bornes), `closedBy`, `closedAt`, et `analyzedBy` : l'admin, sauf s'il clôt sur la cause et l'action déjà écrites, qui restent à leur analyste ; passe l'incident `closed`. La clôture du dernier incident `high` ouvert ou analysé rouvre la machine aux séances programmées. Audit `incident.closed`. |
| `openHighCount` | query interne | route `training/poll` | Le nombre d'incidents `high` de la machine `open` ou `analyzed` (`HIGH_COUNT_LIMIT`, 100, au plus par statut ; seuls ceux-là sont lus) : le champ `incidents_open_high` du poll. |

### Rattrapage des résumés : `sessionReportsBackfill.ts` (ANH-234)

La mutation interne `backfillSummaries` est à lancer une fois après le
déploiement d'ANH-82, par la CLI uniquement :

```bash
npx convex run sessionReportsBackfill:backfillSummaries '{}'
```

Elle n'a été lancée sur aucun déploiement ; seuls les tests en mémoire
`convex-test` l'exécutent. Aucun cron ni fonction applicative ne l'appelle.
Chaque appel lit une page de `sessions`, par l'index `by_status_and_started`,
d'abord `completed`, puis `failed`. Les arguments facultatifs `status`,
`cursor` et `batchSize` permettent de reprendre. Le lot par défaut vaut 25
(`DEFAULT_BATCH_SIZE`), borné de 1 à 100 (`MAX_BATCH_SIZE`, partie entière) ;
une valeur non finie reprend le défaut.

Pour un entraînement `auto` ou `manual` sans résumé, elle planifie le
provisoire sur la télémétrie. Sans final ni `recordProblem`, avec un dépôt
non supprimé et ses trois fichiers vérifiés, elle planifie aussi le final.
Les séances non démarrées, l'ancien mode `recording` et les résumés finaux
ne sont jamais modifiés ; les dépôts supprimés, incomplets ou déjà signalés
en erreur ne déclenchent pas de nouveau calcul final. Les lignes des séances
restent intactes. Le final remplace le provisoire ; l'inverse est impossible.

`SESSION_DELAY_MS` espace les séances de 1 000 ms ; le calcul sur fichier
est planifié 500 ms après celui de la télémétrie. La suite commence après le
dernier créneau du lot, avec une seconde de marge. `{ scheduled, done }`
compte les actions de calcul du lot : `done: false` signifie que la suite
est planifiée, `done: true` que la dernière page de `failed` est traitée.
Après exécution des actions, une relance ne planifie plus de calcul et
conserve les résumés, y compris `computedAt` ; seules les continuations de
lecture nécessaires à la pagination restent planifiées.

### `ecgData.ts` et `sessionSummaries.ts` (historique, lecture seule)

Lectures de l'ECG des séances de l'ancien mode d'enregistrement
(`getRecentEcgData`, `getSessionAllData`, `getSessionEcgRange`,
`getSessionDataStats`, `getLatestEcgBatch`) et de leur résumé (`getSummary`,
`getSummaryWithEcg`). Ces deux modules ne contiennent plus aucune écriture.
Autorisation : pratiquant, admin ou accès à la machine. `getRecentEcgData`
applique un **retard de 5 s** aux gestionnaires sur une séance active. Le site
n'appelle plus que `getSessionDataStats`, pour la carte d'historique du détail
d'une séance.

### `machineConfigs.ts` : configuration des machines (ANH-141)

La console reste l'autorité : ce qui est approuvé ici est une proposition
qu'elle revalide avec ses propres règles, et qu'elle refuse si elle ne la
revalide pas ([raspberry-pi.md, 12](raspberry-pi.md#12-la-configuration-env)).

| Fonction | Droits et effet |
|---|---|
| `getMachineConfig({machineId})` (query) | Admin Anheart : toute machine. Admin d'organisation : machine non supprimée de son organisation. Autres : `null`. Les 20 dernières révisions (la plus récente d'abord), chacune avec ses auteurs résolus, `changedFromApplied` (le diff avec la révision appliquée maintenant), `safetyChange` et `approveBlocked` (`null` quand l'appelant peut approuver ce brouillon, sinon le code qu'il rencontrerait) ; `appliedRevision`, `inForceRevision`, `appliedValues` et `inForceValues` (les valeurs de ces deux révisions, même hors des 20 montrées), `locksAboveLevel`, `reportedHash` (le `config_hash` du heartbeat), `hashMatches`, `configurationStatus`, `defaults` (ceux du contrat, les rayons du registre, le nom et le lieu de la machine, pour une première proposition), `validationLevel` et `canPropose` (`all`, `name_location`, `none` pour une machine supprimée). |
| `proposeConfig({machineId, values, basedOn})` (mutation) | Admin Anheart : toutes les clés. Admin d'organisation : seulement `name` et `location`, par rapport à la révision en vigueur (sans révision en vigueur, rien). Valide comme la console (`machineConfigProblems`) au niveau de validation du registre : tout est refusé d'un coup (`invalid_machine_config`). Refuse la révision en vigueur (`machine_config_unchanged`), et une proposition dont `basedOn`, la révision en vigueur d'où le formulaire est parti (`null` sans elle), n'est plus celle en vigueur (`machine_config_stale`). Un brouillon en attente est remplacé (refusé, « remplacée par la révision N »). |
| `approveConfig({configId})` (mutation) | Une révision qui ne change aucune clé de sûreté par rapport à la révision appliquée : une approbation, l'auteur compris ; un admin d'organisation n'approuve que ce qu'il peut proposer. Une qui en change une, ou la première d'une machine : un admin Anheart autre que l'auteur, qui doit en être un aussi au moment de l'approbation (son rôle est relu alors, pas celui de la proposition) ; `approvedBy` porte alors les deux. Les valeurs sont jugées de nouveau au niveau du registre de cet instant, puis les deux verrous passent par `requireConfigurationAllowed` (ANH-147). Une révision approuvée plus ancienne, non appliquée, est refusée (« remplacée par la révision N avant son application »), et le nom et le lieu de la machine suivent les valeurs. |
| `rejectConfig({configId, reason})` (mutation) | Admin Anheart : un brouillon ou une révision approuvée non appliquée. Admin d'organisation : ses propres brouillons. Motif de 3 à 500 caractères. |
| `signedConfig` (interne) | Le texte que `GET /api/machine/config` signe. |
| `recordApplied` (interne) | Ce que la machine dit d'une révision (`POST /api/machine/config/applied`). Une révision appliquée est une entrée `config_change` du [carnet de bord](#machine_logbook--carnet-de-bord-des-machines-anh-149) (ANH-149). |

Les règles des clés de sûreté (`MOTOR_BACKEND`, `MOTOR_MAX_RPM`,
`ARM_RADIUS_M`, `LEG_TIP_RADIUS_M`, `COAST_TAU_S`, `PROGRAMS_ENABLED`,
`OCCUPANCY_OCCUPIED_ENABLED`) se jugent toujours par rapport à la révision
**appliquée**, celle que la machine fait tourner : une révision approuvée et
pas encore appliquée ne compte pas. Une machine sans révision appliquée (une
console qui tourne encore sur son `.env`) a toutes ses clés « changées ».
Seule une révision approuvée sur le site sert de base et peut être envoyée :
`recordApplied` refuse (`not_approved`, 400 à la machine) l'accusé d'une
révision jamais approuvée, brouillon ou refusée avant toute approbation, de
sorte que la règle des deux admin ne repose pas sur ce que dit la machine.

Quand le niveau de validation descend (`machineRegistry.lowerValidationLevel`),
chaque révision approuvée et pas encore appliquée dont un verrou ne passe
plus à ce niveau est refusée, « machine validée jusqu'au niveau … », au nom
de l'admin qui descend, et auditée (`machine_config.rejected`, `fields` les
verrous). Une révision déjà appliquée reste ce que la machine fait tourner :
`getMachineConfig` donne les verrous au dessus du niveau de la révision
appliquée comme de celle en vigueur (`locksAboveLevel`) : une révision plus
récente sans verrou peut attendre la machine pendant que celle-ci fait encore
tourner le sien. La console juge la révision qu'elle applique contre le niveau
signé avec chaque réponse.

Le nom et le lieu sont aussi écrits par `machines.updateMachine` (fenêtre
d'édition de la machine, gestionnaire compris) : ce chemin ne crée pas de
révision, la console garde le nom de la révision en vigueur jusqu'à la
suivante, et la prochaine proposition part du nom de la machine. Point
ouvert, à trancher par le chef de projet.

### `programmes.ts` : catalogue de programmes (ANH-137)

| Fonction | Droits et effet |
|---|---|
| `list` (query) | Admin Anheart : tous les programmes, avec `simulationReportUrl`, l'URL du rapport joint. Tout autre compte : les programmes `published` du catalogue Anheart (`organizationId` nul), `simulationReport` et `simulationReportUrl` nuls. Anonyme : `not_authenticated`. |
| `create` (mutation) | Admin Anheart. Les champs du profil ; validation du Pi, `profileId` libre et qui n'est pas celui d'un programme de secours de la console (`FALLBACK_PROFILE_IDS`, lus dans `raspberry-pi/config/profiles.default.json`) ; écrit un brouillon `revision: 0`, `medicalParametersVersion` du fichier livré. Dupliquer un programme, c'est le créer depuis sa copie (le site préremplit le formulaire). |
| `updateDraft` (mutation) | Admin Anheart, brouillon seulement. Mêmes contrôles ; efface `simulationReport` et `medicalSignoff`, qui portaient sur d'autres valeurs. |
| `attachSimulationReport` (mutation) | Admin Anheart, brouillon seulement. Fichier PDF ou JSON d'au plus 10 Mio déposé depuis moins d'une heure (URL de dépôt de `machineRegistry.generateUploadUrl`). |
| `validate` (mutation) | De `draft` à `validated`. Admin Anheart autre que `createdBy` et `updatedBy` ; dans cet ordre : validation du Pi sur les valeurs enregistrées, version médicale courante égale à `medicalParametersVersion`, rapport joint, signature médicale `{by, at, note}` bornée. |
| `publish` (mutation) | De `validated` à `published`, admin Anheart : `revision` plus 1 et copie complète dans `programme_revisions`. Refusé `programme_catalog_too_large` si le texte signé du catalogue, ce programme compris, dépassait `max_payload_bytes`. |
| `retire` (mutation) | De `published` à `retired`, admin Anheart : le programme sort du catalogue publié. |
| `publishedCatalog` (query interne) | Le texte que `GET /api/machine/programmes` signe (ANH-138) : `{catalogRevision, unchanged, programmes}` du catalogue Anheart (`organizationId` nul), `programmes` vide quand `since` vaut la révision (`catalogPayload`, `convex/lib/programmes.ts`). |

Chaque mutation est limitée comme toute écriture d'un compte et écrit sa
ligne d'audit. `convex/lib/programmes.ts` porte les champs (repris par le
schéma) et `programmeRefusal`, le miroir de la validation du Pi
([programmes.md](programmes.md#validation-identique-au-pi)).

### `softwareReleases.ts` (registre des versions publiées)

Aucune page du site n'appelle encore ces fonctions. Elles ne sont **pas
limitées à une organisation** : le registre est celui d'Anheart, commun à tous
les clients. « admin » veut dire ici l'admin Anheart seul ; l'admin d'une
organisation cliente est refusé, en lecture comme en écriture.

| Fonction | Autorisation | Rôle |
|---|---|---|
| `recordRelease` (mutation) | admin Anheart | Enregistre une version publiée dans `software_releases`, ou corrige la ligne d'une version déjà connue (une seule ligne par composant et version). Le niveau d'une version du Pi est écrit aussi dans `software_release_levels` : à l'enregistrement, puis à chaque changement de niveau, avec son motif, son auteur et sa date ; une correction qui laisse le niveau en place n'y ajoute rien. Refuse une version qui n'est pas `<composant>-X.Y.Z`, une version du Pi sans niveau de validation, un niveau sur une version `cloud` ou `web`, une date invalide, des notes de plus de 2000 caractères, et un changement de niveau sans `notes`. Erreurs en `ConvexError(message)`. |
| `listReleases` (query) | admin Anheart | Les versions enregistrées, la plus récente d'abord ; filtre `component` optionnel. Chaque version porte `levelHistory` : ses niveaux successifs, du plus ancien au plus récent (`validationLevel`, `reason`, `decidedBy`, `decidedAt`) ; vide pour une version `cloud` ou `web`. |

`deployedCloudVersion` est une query **interne** : elle répond la constante
`CLOUD_VERSION` de `convex/cloudVersion.ts`, donc la version du code déployé
(`cloud-0.0.0-dev` tant qu'aucune release n'a été faite). On la lit avec
`npx convex run softwareReleases:deployedCloudVersion`. `scripts/release.sh`
écrit cette constante en même temps que `convex/VERSION`, et
`convex/cloudVersion.test.ts` échoue si les deux diffèrent.

### `machineRegistry.ts` : fiche et règles du registre (ANH-147)

| Fonction | Droits et effet |
|---|---|
| `getRegistry` (query) | Admin Anheart : toute machine, même supprimée. `org_admin` : machine non supprimée de sa propre organisation. Autres cas : `null` ; anonyme : `not_authenticated`. Retourne les champs du registre, contacts résolus en `{userId, firstName, lastName}`, auteurs résolus, URL de la fiche, de son historique et des comptes rendus, `effectiveLevel` et `canEdit` (admin et machine non supprimée). |
| `listRegistryBadges` (query) | Machines non supprimées de toutes les organisations pour l'admin Anheart, de sa propre organisation pour `org_admin`, `[]` pour les autres rôles ; anonyme refusé. Par machine : niveau effectif, statut de version et statut de configuration. Aucun champ `alerts` ni lecture des séances : les alertes restent sur la fiche. |
| `listContactCandidates({machineId})` (query) | Admin Anheart uniquement. Membres actifs de l'organisation de la machine, hors comptes supprimés dans Clerk, sous la forme `{userId, firstName, lastName, role}` (rôle dans cette organisation, sans e-mail). Tri par nom, prénom puis identifiant. La même règle contrôle les contacts proposés, lus et enregistrés. Machine absente ou supprimée : `machine_not_found` ; sans organisation : liste vide. |
| `checkConfigurationLock` (query) | Même accès que la fiche ; verdict `{allowed, requiredLevel, reachedLevel, message}` pour une clé et sa valeur booléenne. Le formulaire de configuration (ANH-141) en affiche le `message`. |
| `generateUploadUrl` (mutation) | Admin Anheart uniquement ; URL de dépôt Convex Storage. |
| `updateIdentity` (mutation) | Admin Anheart uniquement ; champ absent inchangé, `null` efface ; contrôle des contacts et de la version attendue. |
| `recordRadii` (mutation) | Admin Anheart uniquement ; enregistre ensemble les deux rayons, la date et le nom du mesureur. |
| `attachDriveParameterSheet` (mutation) | Admin Anheart uniquement ; vérifie la pièce jointe et conserve l'ancienne fiche dans l'historique. |
| `addValidationReview` (mutation) | Admin Anheart uniquement ; compte rendu joint et versions enregistrées, montée d'un seul niveau. |
| `lowerValidationLevel` (mutation) | Admin Anheart uniquement ; niveau strictement inférieur avec motif conservé. |

Toutes les mutations visant une machine refusent une machine absente ou
supprimée (`machine_not_found`). Les refus métier sont des codes traduits
`errors.<code>` ; les autres rôles ne peuvent écrire (`not_authorized`).

`configurationLocks` expose le verdict pour activer `PROGRAMS_ENABLED`
(niveau requis `auto`) et `OCCUPANCY_OCCUPIED_ENABLED` (niveau requis
`occupied`). Désactiver une clé est autorisé. Un niveau stocké incohérent
avec son historique ou inconnu est lu comme `none` : activer est refusé,
désactiver reste permis. Seule la fonction pure `configurationLockVerdict`,
appelée directement avec un niveau inconnu, refuse toute valeur.
Le message de refus est exactement
`machine validée jusqu'au niveau auto` pour une machine au niveau `auto`.
`requireConfigurationAllowed` dans `convex/lib/machineRegistry.ts` fournit
le garde serveur, avec le refus `machine_validation_insufficient`.
L'écriture de configuration d'ANH-141 doit afficher le `message` renvoyé par
`checkConfigurationLock` (« machine validée jusqu'au niveau X ») ; le garde
conserve son code d'erreur structuré.

Le niveau effectif vaut `validation.level` uniquement s'il égale
`levelAt(validation, maintenant)`, sinon `none` (fermeture sur incohérence).
Tous les verdicts, statuts de version, seuils d'alerte, badges et règles de
montée ou descente utilisent ce niveau effectif. `getRegistry` le renvoie
à côté du niveau stocké ; la fiche avertit si les deux diffèrent.
Un registre incohérent peut rester bloqué lorsque son historique n'est pas
vide, par exemple avec `auto` stocké et une seule revue `bench` : les mutations
publiques refusent l'ajout d'une revue (`validation_level_not_next`) et la
descente de niveau (`validation_level_not_lower`). Dans ce cas, seule une
intervention en base par Anheart permet la réparation ; ce point reste à
suivre.
Les auteurs `by`, `attachedBy` et `updatedBy` sont résolus à la lecture en
`{userId, firstName, lastName}`, sans e-mail. Pour un compte supprimé ou
absent, seul `{userId}` est renvoyé ; les identifiants stockés sont conservés.

`configurationProposal` propose `ARM_RADIUS_M` et `LEG_TIP_RADIUS_M` depuis
les mesures du registre, ou `null` si elles manquent ; la configuration
centralisée (ANH-141) les reprend dans les valeurs par défaut d'une première
proposition (`machineConfigs.getMachineConfig`, `defaults`). Le badge
`configurationStatus` vient des révisions de
[`machine_configs`](#machine_configs--la-configuration-des-machines-anh-141) :
`unavailable` sans révision approuvée, `pending` tant que la révision en
vigueur est approuvée et pas encore appliquée, `applied` quand elle l'est et
que le heartbeat en donne l'empreinte, `mismatch` (« configuration appliquée
≠ approuvée ») quand le heartbeat en donne une autre ou aucune. Les deux
verrous sont tenus par `machineConfigs.proposeConfig` et `approveConfig`, qui
appellent `configurationLockVerdict` et `requireConfigurationAllowed`. Le
refus OTA reste bloqué par ANH-116.
Il n'y a aucun verrou supplémentaire au lancement distant : décision du
chef de projet, suivie par ANH-102 et ANH-107.

`versionStatus` vaut d'abord `unknown` sans version annoncée, puis
`not_validated` si la version annoncée ne satisfait pas
`releaseAllowedOnMachine`, même sans version attendue. Si la version annoncée
est autorisée, le statut vaut `unknown` sans version attendue, `up_to_date`
si elle égale l'attendue, sinon `outdated`. Une version absente des releases
n'a aucun niveau enregistré.
`expectedVersionAllowed` applique la même règle à l'attendue et vaut `null`
si aucune n'est définie. `medicalKeyIsTest` expose le blocage médical.

Deux alertes sont calculées à la lecture. `programs_enabled_without_auto`
signale `machines.programsEnabled === true` sous le niveau `auto`.
`person_on_board_without_occupied` compte, parmi les 50 séances les plus
récentes que le lecteur peut lire sur cette machine, celles avec une personne
à bord alors que le niveau
historique au début était inférieur à `occupied`, et donne la date de la
plus récente. L'admin Anheart lit toutes les séances ; `org_admin` ne compte
que celles dont `organizationId` égale son organisation, jamais celles sans
organisation. Ce filtre Convex précède `.take(50)` pour que les séances
illisibles ne masquent pas les séances lisibles.
Les séances `pending` sont exclues, ainsi que les séances
`failed` avec un `endCode` de `ARMING_REFUSAL_CODES` (refus à l'armement,
expiration comprise), `cancelled_before_start` (annulation par `requestStop`
avant départ) ou `refused_by_machine` (refus du Pi d'un lancement encore
`pending`, terminé par `/training/end`, raison au préfixe
`refusee par la machine : ` écrit par `raspberry-pi/src/cloud_sync.py`), ou,
sans `endCode`, dont `endReason` commence par `Cancelled before start by` ou
par ce préfixe : les lignes écrites avant ces deux codes, et un refus du Pi
arrivé sur une séance que le serveur tenait déjà démarrée (2xx du départ
perdu). Le prédicat est un seul, `endedBeforeStart`
(`convex/sessionReports.ts`), que les rapports lisent aussi.
Seules les fins avant départ connues sont exclues ; toute autre fin compte,
l'alerte penchant vers le signalement (fail closed). Une séance armée reste
comptée même si elle échoue ensuite.
Une séance `auto` a toujours une personne à bord ; pour les
autres, un segment des notes séparé par `; ` doit valoir exactement
`Occupancy: occupied`. Les revues et descentes permettent de retrouver le
niveau à cet instant si le niveau courant est cohérent avec son historique ;
sinon toutes les séances sont évaluées au niveau `none`. À date égale, l'ordre
est celui des transitions valides
en conservant l'ordre de chaque historique ; un historique incohérent est lu
comme `none`. Une descente ultérieure ne dénonce pas une séance
qui avait commencé au niveau `occupied`.

### `notifications.ts` (alertes aux gestionnaires, ANH-90)

**Qui les écrit.** Le serveur, là où il voit l'événement, jamais un client.
La fonction qui voit l'événement ne fait que **planifier** l'alerte
(`scheduleAlert`, `convex/lib/notifications.ts`) ; une mutation à part,
`notifications.deliver` (interne), l'écrit aussitôt (`notifyMachine`). Rien
de ce qui se passe en l'écrivant, ou en mettant son e-mail en file, ne peut
faire échouer ni annuler le heartbeat, le lot d'événements, la fin, le
départ, la tâche planifiée ou le lancement qui l'a demandée. Ne passent que
des identifiants et un code de la machine.

**Livraison isolée (ANH-237).** Chaque destinataire est traité dans une
sous-transaction (`notifications.deliverRecipient`) : lectures puis une seule
écriture de son alerte, suivie de la partie e-mail dans son propre bloc
d'erreur. Un réglage dupliqué laisse l'alerte du site et marque son e-mail
`failed`. Un échec d'écriture est repris pour ce destinataire seul, sans
recompter l'événement des autres. `DELIVERY_MAX_ATTEMPTS` vaut 3, avec
`DELIVERY_RETRY_DELAYS_MS` de 1 s puis 10 s. Un échec avant la boucle reprend
la livraison entière avec les mêmes bornes ; à épuisement, une seule ligne
structurée ne contient que des identifiants et des codes.

| Type | Demandée par | Quand |
|---|---|---|
| `machine_offline` | `machines.checkOfflineMachines` (tâche de §7) | La machine passe `offline` : aucun heartbeat depuis 90 s (`LIVE_FRESH_MS`). |
| `drive_fault` | `training.updateLive` (route du heartbeat) | L'état en direct du heartbeat dit le variateur en défaut (`driveState: "fault"`) et le précédent ne le disait pas. En séance ou non. La séance nommée par l'état est jointe si c'est une séance de cette machine. |
| `drive_fault` | `training.storeEvents` (route des événements) | Un événement `drive_fault` de l'enregistrement d'une séance, autre que `cleared` ; son mnémonique est gardé (`OHF (LFT 17): …` donne `OHF`). |
| `session_failed` | `training.endTrainingSession` (route de fin) | La machine termine une séance comme échouée (refus de départ par la machine compris). Une seule fois : une fin renvoyée ne change rien. |
| `session_failed` | `failBeforeStart` (`training.ts`, ANH-144) | Un lancement refusé avant que sa machine l'arme : par la tâche `sweepPendingSessions` (expiré, droit retiré, physiologie changée…), par la route de départ (`markTrainingStarted`, 409), expiré par un nouveau lancement, ou expiré à l'inscription d'une version des paramètres médicaux (`medicalParameters.registerVersion` → `medicalParametersStore.insertVersion` → `settlePendingLaunchesForRegistration`). La liste rend son `endCode` (`reasonCode`), que la page traduit. Une confirmation répétée n'alerte pas de nouveau. |
| `safety_verdict` | `training.storeEvents` | Un événement `verdict` dont l'action termine la séance : `RAMP_DOWN`, `QUICK_STOP`, `GO_SILENT`, ou une action que ce serveur ne sait pas lire (côté sûr). `FREEZE` et `REDUCE`, qui régulent sans arrêter, et `cleared` ne donnent rien. L'action la plus sévère est gardée. |
| `incident_high` | `openIncident` et `join` (`convex/lib/incidents.ts`, ANH-145) | Un incident de gravité haute s'ouvre, ou un incident existant devient haut (un incident clos se rouvre alors). Va aux seuls admins actifs de l'organisation Anheart (`anheartOrganization`), écrite dans cette organisation, jamais aux gestionnaires ni aux admins de l'organisation de la machine. Regroupée par séance avec l'alerte `incident_high` non lue de la même séance, jamais avec une autre (`sessionPriority` 0). Sans e-mail par défaut. |

**Refus de la console (ANH-237).** La console envoie déjà le refus d'un
lancement par `POST /api/machine/training/end` :
`{sessionId, failed: true, reason, endedAt?}`, avec la raison
`refusee par la machine : <détail>`, construite par `cloud_sync.py`
(`_owe_refusal`) et transportée par `record_uplink.owe_refusal`.
Ce refus donne une alerte `session_failed` à chaque destinataire, nommant
la séance, sans détail ni texte de la machine sur l'alerte. La raison reste
sur la séance et `list` ne la rend qu'à qui peut lire cette séance.
Un type ou un code dédié reste en suivi : il exige d'abord un code envoyé
par le Pi dans le contrat, sans déduire ce code de son texte libre.

Ce que la machine écrit est lu dans le format du Pi
(`raspberry-pi/src/record/session.py` : « règle (ACTION): détail » pour un
verdict, « MNÉMONIQUE (LFT code): message » pour un défaut) ; seul le code
est gardé, et seulement s'il est un jeton en majuscules. Un événement
renvoyé (déjà stocké) n'alerte pas de nouveau. Une annulation par
`requestStop` n'est pas une alerte.

**Qui les reçoit.** Les admins actifs de l'organisation de la machine et les
gestionnaires liés à la machine (`machine_gestionnaires`) qui sont encore
gestionnaires actifs de cette organisation ; pas un compte supprimé dans
Clerk, pas un patient, pas l'équipe Anheart en tant que telle (ses alertes
de flotte sont celles d'ANH-150). Rien pour une machine supprimée, sans
organisation, ou dont l'organisation est supprimée.

**Regroupement (ANH-237).** Une séance donne une seule alerte **non lue** par
destinataire, pour la même organisation et la même machine : `drive_fault`,
`safety_verdict` et `session_failed` qui nomment la même séance s'y fondent,
quel que soit l'ordre des livraisons. Le type gardé est le plus précis :
`drive_fault` > `safety_verdict` > `session_failed`. Il peut monter après
coup. `count` additionne les événements fondus, de tous types (heartbeat,
verdict, défaut, fin) : ce n'est pas le nombre de fois où le type affiché
s'est produit, et la page dit « N événements regroupés ». `updatedAt` avance et `sessionId`
reste celui de la séance. Pour le même type, `foldedDetail` garde l'action
la plus sévère d'un verdict ou le dernier code du variateur ; quand le type
monte, le code de l'arrivant remplace le détail ; un type moindre ne change
pas ce détail. Seuls les codes filtrés par `CODE` sont conservés.
Quand le type monte et que l'arrivant n'a pas de code (un heartbeat), le
détail reste celui de l'alerte : l'action d'un verdict reste lisible, et la
page la nomme comme une action (« Arrêt progressif demandé »), non comme un
code du variateur, jusqu'à l'arrivée du code du défaut.

**E-mail.** Une alerte a un seul e-mail, celui de son type de création.
Quand le type monte et qu'aucun e-mail n'a été mis en file pour cette alerte
(type de création non choisi par le destinataire, ou envoi indisponible à la
création), un e-mail du nouveau type part si le destinataire le veut. Limite :
un e-mail déjà `failed` (reprises épuisées ou réponse finale) n'est pas
retenté par les événements fondus ensuite ; l'alerte du site, elle, avance.

Une alerte lue n'absorbe plus rien : l'événement suivant crée une nouvelle
alerte, avec son e-mail selon les réglages, puis les événements suivants de
la séance se fondent dans cette nouvelle alerte non lue. Les destinataires
restent indépendants, chacun dans sa sous-transaction.

Sans séance, `machine_offline` se regroupe par machine et type, sans borne
de temps, tant que l'alerte n'est pas lue. Un `drive_fault` ne se fond que
dans **le même défaut, dans la borne de temps** `SAME_FAULT_MS`
(`LIVE_FRESH_MS`, 90 s : la console envoie un heartbeat toutes les 10 s, et
au delà de 90 s sans heartbeat le serveur tient la machine hors ligne et ne
peut plus distinguer un défaut du suivant).

Un `drive_fault` sans séance se fond dans l'alerte `drive_fault` non lue
sans séance de la machine changée depuis moins de `SAME_FAULT_MS`. Sinon, il
se fond dans l'alerte non lue de séance changée en dernier dans cette borne,
si l'enregistrement de cette séance a reçu un défaut dans cette même borne.

Un événement d'une séance (défaut, verdict, fin en échec, heartbeat qui la
nomme), sans alerte non lue de cette séance, reprend l'alerte `drive_fault`
non lue sans séance de la machine écrite depuis moins de `SAME_FAULT_MS`.
Pour un verdict ou une fin, l'enregistrement de la séance doit aussi avoir
reçu un défaut depuis moins de `SAME_FAULT_MS` : la fin tardive d'une séance
dont l'alerte a été lue ne donne pas son nom à l'alerte d'un défaut plus
récent. L'alerte prend alors cette séance.

Une seule exception, la fenêtre datée : quand cet événement arrive alors que
le serveur a déjà terminé la séance (`endedAt`), que sa console a daté son
départ (`machineStartedAt`, axe de la machine, dates sur l'horloge du
serveur) et que le destinataire n'a aucune alerte non lue de cette séance,
il reprend aussi une alerte sans séance écrite entre son `startedAt` et
`SAME_FAULT_MS` après son `endedAt`. L'ordre du Pi, qui envoie les
événements avant la fin, ne produit presque jamais ce cas, et un heartbeat
sans séance ne regarde jamais cette fenêtre. Une séance active ou
interrompue pour le serveur, un enregistrement rattrapé après un
redémarrage de la console (sa fin arrive en dernier) ou une console sans
axe (dates de l'horloge du Pi) n'ont que la borne de `SAME_FAULT_MS`.

Au delà de la borne, un défaut donne une nouvelle alerte et son e-mail : un
défaut hors séance lu par l'un et pas par l'autre, puis un défaut d'une
séance trois semaines plus tard, en donne une seconde à chacun ; de même pour
l'enregistrement d'une séance arrivé deux heures en retard, plus de 90 s
après un autre défaut hors séance. Un `drive_fault` ne reprend jamais une
alerte liée à une autre séance, et l'horloge du Pi n'élargit jamais la
fenêtre : au pire, une alerte de plus.

« Arrivés à moins de 90 s » se lit à l'heure d'arrivée au serveur, quelles
que soient les dates réelles des défauts. Deux défauts différents de la même
machine arrivés à moins de 90 s l'un de l'autre se fondent donc, comme un
défaut qui se répète, même quand l'un est ancien : l'enregistrement d'une
séance qui arrive deux heures en retard, 60 s après un autre défaut hors
séance, se fond dans l'alerte de ce défaut récent. L'alerte reste non lue et
les compte tous les deux ; le défaut fondu n'envoie pas son propre e-mail,
mais un e-mail de défaut variateur sur la même machine est parti au plus
90 s plus tôt.

**Lecture bornée (ANH-237).** Une livraison ne lit plus toutes les non lues
de la machine : l'index
`by_user_and_organization_and_machine_and_read_and_session` donne celles de
sa séance et celles sans séance, au plus `FOLD_SCAN` (50) chacune, les plus
récentes d'abord, alors que le regroupement n'en laisse qu'une par séance et
peu sans séance. Un `drive_fault` sans séance lit en plus les alertes de la
machine changées depuis moins de `SAME_FAULT_MS`
(`by_user_and_organization_and_machine_and_updated`), 50 au plus. Au delà
d'une borne, une alerte de plus, jamais une alerte perdue. Le même index sert
aux non lues visibles des gestionnaires ; l'ancien index
`by_user_and_organization_and_machine_and_read`, dont il prolonge les champs,
est retiré.

**Un défaut, une alerte (EX-5).** Un heartbeat en défaut qui ne nomme pas
la séance (séance déjà finie côté Pi, ou pas encore déclarée) et la séance
dont l'enregistrement tient ce défaut sont un seul événement, selon les
règles ci-dessus. L'enregistrement tient un défaut quand l'un des 50 derniers
événements de la séance (`FAULT_SCAN`) est un `drive_fault` autre que
`cleared`, ou le verdict de la règle `drive_fault` du Pi
(`drive_fault (RAMP_DOWN): …`) ; le défaut termine la séance, il est donc
parmi ses derniers événements. Aucune alerte ne disparaît ni ne descend.

Garantie, selon l'ordre d'arrivée, pour le même défaut : **1 alerte et
1 e-mail par destinataire** quand le heartbeat et l'enregistrement de la
séance arrivent à moins de `SAME_FAULT_MS` l'un de l'autre, dans les deux
ordres. Le heartbeat, le verdict et l'événement du
défaut, dans les 6 ordres et aussi en un seul lot (verdict planifié avant le
défaut par `storeEvents`), donnent ainsi 1 alerte de compteur 3 ; avec la
fin en échec, à toute place, compteur 4 (tests par les mutations internes
des routes, et deux ordres par les routes HTTP elles-mêmes). Ni `training.ts`, ni `http.ts`, ni
le contrat ne changent. Une séance dont l'enregistrement ne tient aucun
défaut (verdict cardiaque seul, par exemple) reste à part d'un défaut sans
séance : 2 alertes. Deux défauts d'une même séance donnent 2 alertes au
destinataire qui a lu la première, une seule alerte de compteur 6 à celui
qui ne l'a pas lue (une alerte non lue par séance).

Limites, qui donnent encore 2 alertes pour un même défaut : un heartbeat
et l'enregistrement arrivés à plus de `SAME_FAULT_MS` l'un de l'autre, même
pour une séance datée (heartbeat au départ et enregistrement 10 min plus
tard, ou enregistrement, fin, puis heartbeat 100 s après). Par exemple, un lien coupé
puis rétabli dont l'enregistrement met plus de 90 s à suivre le heartbeat de
la reconnexion, ou une route du heartbeat qui échoue plus de 90 s pendant
que les lots d'événements passent. Et, quand seul un verdict d'une autre
règle est arrivé à la livraison du heartbeat, puis le défaut ensuite. Le défaut doit être stocké quand arrive l'autre moitié : le Pi
envoie les événements avant la fin.

Ce regroupement s'applique aussi aux verdicts hors défaut variateur : par
exemple, `hr_drop (RAMP_DOWN)` et la fin en échec de la même séance donnent
une seule alerte `safety_verdict`, de compteur 2, dans les deux ordres.
`FREEZE` et `REDUCE` restent sans alerte, et le seuil hors ligne reste 90 s.

**Délai.** Le défaut du variateur est demandé à la réception du heartbeat qui
le porte (la console en envoie un toutes les 10 s) ou du lot d'événements
(envoyés à chaque étape du lien, toutes les secondes), et écrit par la
mutation planifiée sans délai (`runAfter(0)`) ; la cloche du site se met à
jour par abonnement, sans attendre.
Tant que la console joint Convex, un gestionnaire connecté au site le voit
donc en moins d'une minute. La machine hors ligne est écrite au passage de
la tâche qui suit les 90 s sans heartbeat, donc entre 90 s et 150 s après
le dernier heartbeat. L'e-mail part par une action interne REST,
sans délai garanti. Rien de cela n'a été mesuré contre un déploiement.

| Fonction | Type | Autorisation | Effet / retour |
|---|---|---|---|
| `list` | query | connecté ; vide pour un `user` | Les 50 alertes visibles de l'appelant les plus récemment changées, **dans l'organisation de l'appel**, sélectionnées avant la coupe. Pour chacune : type, machine et son nom actuel, `machineDeleted`, `detail`, `count`, dates, `read` ; la séance (`sessionId`) seulement si l'appelant peut la lire (`canAccessSession`). Si elle est lisible et que l'alerte est `session_failed` ou que la séance est en échec (`status === "failed"`), sa raison de fin et son `endCode` (`reason`, `reasonCode`) sont lus sur la séance à ce moment, quel que soit le type de l'alerte. |
| `unreadCount` | query | jamais de refus | Le nombre d'alertes non lues visibles, 100 au plus ; `null` pour un visiteur déconnecté, un compte inconnu, un appel sans organisation acceptée et un `user`. C'est ce que lit la cloche de l'en-tête, sur toutes les pages. |
| `markRead` | mutation | admin ou gestionnaire ; sa propre alerte visible, dans l'organisation de l'appel | Marque l'alerte lue. Une alerte invisible, d'un autre compte ou d'une autre organisation : `notification_not_found`, comme une alerte inexistante. |
| `markAllRead` | mutation | admin ou gestionnaire | Lit et marque au plus 500 alertes visibles non lues par transaction (`MARK_ALL_READ_LIMIT`) ; renvoie `{marked}`, le nombre marqué dans cette transaction. La suite est planifiée sans nouveau clic. Les alertes invisibles restent non lues. |
| `getSettings` | query | connecté ; `null` pour un `user` | `{emailAvailable, email}` : si le déploiement envoie des e-mails (les trois variables du §8), et le choix par type, valeurs par défaut comprises. |
| `updateSettings` | mutation | admin ou gestionnaire | `{type, email}` : choisit si ce type part aussi par e-mail pour l'appelant. |

**Visibilité (ANH-237).** Une même règle, dans
[`convex/lib/notificationVisibility.ts`](../convex/lib/notificationVisibility.ts), sert à `list`, `unreadCount`,
`markRead` et `markAllRead` : l'alerte appartient à l'appelant et à
l'organisation de l'appel ; l'appelant est admin Anheart, admin de cette
organisation, ou gestionnaire lié à la machine par un lien
`machine_gestionnaires` de cette organisation. Cette décision ne lit aucun
document `machines` ni `sessions`. Elle repose sur l'hypothèse du produit :
**une machine ne change pas d'organisation** ; l'organisation de l'alerte et
celle du lien sont donc celles de la machine. Un gestionnaire retiré d'une
machine ne voit plus ses alertes, même si elles sont plus récentes que les
alertes encore visibles.

Pour les admins, les index par destinataire et organisation sélectionnent
directement les alertes visibles. Pour un gestionnaire, les index par
destinataire, organisation et machine ne lisent que les machines liées : la
liste prend au plus 50 lignes par machine, fusionne par `updatedAt`
décroissant puis garde 50 lignes au total ; le compteur s'arrête à 100 non
lues visibles au total. `unreadCount` ne lit ni machines ni séances : un
heartbeat qui réécrit le statut ou le direct d'une machine ne change pas
ses dépendances. `list` lit la machine pour son nom et son état de
suppression ; les droits de la séance restent vérifiés séparément.

Une machine supprimée logiquement conserve ses liens : ses alertes restent
visibles et comptées pour l'admin d'organisation et le gestionnaire encore
lié, **comme ses séances restent lisibles**. `machineDeleted: true` permet
au site de remplacer le lien vers sa fiche par « Machine supprimée » ; le
lien vers une séance lisible reste proposé. Un gestionnaire délié ne voit
ni ses alertes ni les séances dont l'accès dépendait de ce lien.

Quand un lot de `markAllRead` atteint 500 lignes, il planifie
`notifications.continueMarkAllRead` (mutation interne, `runAfter(0)`). Chaque
lot relit l'utilisateur, l'organisation, son appartenance et son rôle
effectif, puis réapplique la règle de visibilité et la même borne de 500
lignes d'alertes. Si le compte, l'organisation ou le rôle ne permet plus
l'accès, la suite s'arrête ; les liens retirés entre deux lots ne donnent
plus accès aux alertes restantes.

Les trois mutations publiques prennent un jeton de la limite par compte (ANH-166).
`notifications.purge` (interne, tâche de §7) supprime les alertes inchangées
depuis 90 jours, lues ou non, par lots de 500. Supprimer un compte
(`users.deleteUser`) supprime ses alertes des organisations retirées, et son
choix d'e-mails quand le compte lui-même est supprimé.

**L'e-mail** (`convex/lib/notificationEmail.ts`) ne dit que le type d'alerte,
le nom de la machine (sur une ligne, 80 caractères au plus) et un lien vers
la page des alertes du site (`{SITE_URL}/{langue}/dashboard/notifications`).
Jamais de fréquence cardiaque, de nom de passager, de raison de fin, ni
d'identifiant de séance : la page derrière le lien les montre à qui peut les
lire. Il est écrit dans la langue du compte (`users.language`). Il n'est mis
en file que si le déploiement a ses trois variables (§8), que le
destinataire veut ce type par e-mail et qu'il a une adresse.

Un seul e-mail est mis en file par alerte, à sa création, selon le réglage
du type de départ. Il ne dit que ce type de départ, même si l'alerte monte
ensuite en précision ; cette montée ne renvoie aucun e-mail. Seule
exception : si aucun e-mail n'a été mis en file à la création (type non
choisi, envoi indisponible), une montée vers un type que le destinataire
veut en met un en file, de ce nouveau type. `email.type`
conserve le type de création, y compris si la montée précède le premier
envoi ou arrive entre deux reprises : le type et le corps restent ainsi
identiques malgré cette montée entre les tentatives pour la même clé
d'idempotence. Pour une ligne antérieure sans `email.type`, l'envoi reprend
le type de l'alerte.
« Machine hors ligne » reste sans e-mail par défaut.

**Un type de plus.** Ajouter un type dans `notificationTypeValidator` et
`notificationEmailFields` de `convex/schema.ts`, une entrée de
`NOTIFICATION_TYPES` dans `convex/lib/notifications.ts` avec sa
`sessionPriority` et `emailByDefault`, le choix correspondant dans
`emailChoicesValidator` (`convex/notifications.ts`), le type dans `TYPES`
de la page des alertes (`app/[locale]/dashboard/notifications/page.tsx`),
les libellés français et anglais d'`alertEmail`
(`convex/lib/notificationEmail.ts`), et ses deux traductions dans
`messages/fr.json` et `messages/en.json`. Appeler ensuite `scheduleAlert`
là où l'événement est vu. `incident_high` (ANH-145) a suivi cette liste, sauf
`TYPES` : la page ne propose pas de l'envoyer par e-mail, l'utilisateur a
coupé les alertes par e-mail en production et seuls les admins Anheart la
reçoivent.

---

## 6. Routes HTTP machine (`convex/http.ts`)

**Hôte** : l'URL `.convex.site` du déploiement (pas `.convex.cloud` : les routes
HTTP n'y existent pas).

**Authentification** : chaque route exige
`Authorization: Bearer <clé API de la machine>`. Sans en-tête : **401**
`{"error": "unauthorized", "message": "Missing Authorization header"}`.
Clé inconnue, révoquée ou expirée : **401**
`{"error": "unauthorized", "message": "Invalid API key"}`, la même réponse
dans les trois cas.

**Contrat** : chaque route (13 des 14, l'exception suit) exige ensuite l'en-tête
`X-Anheart-Contract: <majeure.mineure>`, vérifié **après** la clé et avant
tout traitement, par le même point de passage que l'authentification
(`validateMachineAuth`, `convex/lib/machineHttpAuth.ts`). En-tête absent,
illisible, ou d'une majeure non servie : **426**
`{"error": "contract_unsupported", "message": "…", "supported": ["1"]}`,
et rien n'est lu ni écrit, hors la dernière utilisation de la clé (ci-dessous,
au plus une fois par minute). Une mineure plus récente que celle du serveur
est acceptée. Voir [Versions et compatibilité](#11-versions-et-compatibilité).

**Une seule exception : la demande d'arrêt.**
`GET /api/machine/training/status` répond quelle que soit la version
annoncée, en-tête absent compris ; la clé de la machine reste exigée. C'est
la route qui porte `stopRequested`, et un arrêt a le même sens dans toutes
les versions : le refuser ne serait jamais le côté sûr. Sans cette exception,
une demande d'arrêt du tableau de bord n'atteindrait plus une séance en cours
dès que le serveur ne sert pas la majeure de la console. La route ne fait que
lire, et sa réponse annonce `server_contract_version` : une console d'une
autre majeure n'en retient que ce qui arrête, `stopRequested: true` ou
`active: false`. Les routes exemptées sont
listées dans `contracts/machine-api.json` (`contract_exempt_routes`), et
passent par `authenticateMachineRequest` au lieu de `validateMachineAuth`.

**Une seule route sans clé : l'appairage.** `POST /api/machine/pair`
(contrat 1.17) est celle par où une console qui n'a pas encore de clé en
reçoit une ; elle exige l'en-tête du contrat et non la clé, et le fichier
partagé la liste avec sa raison (`machine_key_exempt_routes`).
[Ci-dessous](#lappairage-dune-console-contrat-117-anh-115).

La suppression (`isDeleted`) ou la désactivation explicite
(`authenticationEnabled: false`) produit aussi **401**, sur les 14 routes et
les deux queries internes d'authentification, quelle que soit la clé. Une
machine simplement `offline` peut envoyer son heartbeat avec une clé valide.
Une machine restaurée retrouve ses clés qui n'ont été ni révoquées ni
expirées pendant sa suppression.

**Plusieurs clés (ANH-165).** Une machine a ses clés dans `machine_api_keys`
(§2). Toutes celles qui ne sont ni révoquées ni expirées ouvrent les routes :
pendant le chevauchement d'une rotation, l'ancienne et la nouvelle. Une clé
expirée est refusée dès son `expiresAt`, sans attendre que la tâche la marque
révoquée : la query d'authentification refuse à sa propre horloge et rend
`expiresAt` ; l'action de la route compare de nouveau à la sienne. Une réponse
gardée par Convex ne rouvre donc pas une clé expirée (ANH-238). Une clé révoquée
ou d'une machine supprimée ou désactivée est refusée dès la requête suivante :
ces écritures modifient les documents lus par la query, ce qui invalide toute
réponse gardée.

La clé contient un sélecteur public aléatoire de 16 octets et un secret
aléatoire de 32 octets, encodés en hexadécimal. `crypto.getRandomValues` génère
ces valeurs ainsi qu'un sel indépendant de 16 octets. Le vérificateur est
exactement `HMAC-SHA-256(key = sel, message = UTF-8(clé complète))` : une
construction SHA-256 salée, et non un simple encodage ni `SHA-256(clé)`.
Le sel est public ; la résistance à la recherche exhaustive vient du secret
aléatoire de 256 bits. Ce mécanisme n'est pas destiné à des mots de passe humains.

L'index `by_selector` de `machine_api_keys` sélectionne une seule clé ; une
clé révoquée ou expirée, ou dont la machine est supprimée ou désactivée, est
refusée ; puis WebCrypto `subtle.verify("HMAC", …)` vérifie le digest ; aucune
comparaison JavaScript de secrets n'est effectuée. La table est le seul endroit
où une clé est cherchée (ANH-238) : un sélecteur qu'elle ne tient pas n'ouvre
rien, même avec un secret qui a été valide. Le repli sur l'ancien champ
`machines.apiKey` a quitté le code avec ce champ. Le [runtime Convex](https://docs.convex.dev/functions/runtimes)
prend en charge WebCrypto ; son [vérificateur HMAC natif](https://github.com/get-convex/convex-backend/blob/588c89b23f669e9ab158848d1ecd53707dac09b8/crates/webcrypto/src/hmac.rs)
appelle `aws_lc_rs::hmac::verify`, dont la [comparaison est à temps constant](https://docs.rs/aws-lc-rs/1.16.3/aws_lc_rs/hmac/fn.verify.html).
La recherche du sélecteur et les rejets de format/état ne promettent pas un
temps constant pour la requête entière. Les tests locaux vérifient le résultat
et un vecteur indépendant, pas les temps d'exécution du service hébergé.

La création d'une machine renvoie `{machineId, apiKey}` et celle d'une clé
`{keyId, apiKey, prefix}`, une seule fois. Les lectures sélectionnent leurs
champs sans credential ; aucun journal applicatif n'enregistre la clé, et aucun
refus ne la contient. Une rotation laisse les anciennes clés valides pendant
le chevauchement (24 h par défaut), puis les refuse ; une révocation, ou une
rotation sans chevauchement, les refuse dès la requête suivante. Les champs de
suppression/désactivation de la machine restent inchangés.

**Dernière utilisation, au plus une fois par minute.** L'authentification ne
fait que lire (`machines.getMachineByApiKey` est une query). Elle rend les dates
brutes `expiresAt` et `lastUsedAt` avec l'identifiant de la clé. L'action juge
à sa propre horloge : sans dernière utilisation écrite, ou quand elle a une
minute ou plus, la route tente l'écriture (`machineKeys.recordKeyUse`, qui
revérifie la minute dans sa transaction) : une machine qui envoie une requête
toutes les quelques secondes écrit `lastUsedAt` une fois par minute, pas à
chaque requête. Une clé pas encore déplacée dans la table n'a pas de dernière
utilisation. Un échec d'écriture est journalisé sans la clé ni l'exception,
ignoré, puis rattrapé à la requête suivante puisque la date reste due. La réponse
n'en dépend jamais, demande d'arrêt et fin de séance comprises.
L'ordre ne change pas : la clé, puis le contrat, puis la limite
de débit de la machine (ANH-166), comptée après l'authentification. La
dernière utilisation est donc tentée, si elle est due, pour toute requête dont
la clé est acceptée, même refusée ensuite (426, 429, 413, 400). La clé a été
présentée et vérifiée : cette date indique si une clé remplacée sert encore
avant sa révocation, ou si une clé volée sert. Une console d'une autre majeure
se sert toujours de sa clé, au moins pour demander l'arrêt. Cette écriture
ne consomme aucun jeton du seau de débit : « rien n'est écrit », ailleurs dans
cette page, s'entend hors de cette date.

**Erreurs** : tout refus des 17 routes machine (les 401 et les 426 compris)
a la forme
`{"error": "<code stable>", "message": "<texte>"}`. Le code ne change pas
d'une version à l'autre ; le texte, en anglais, est fait pour être lu et peut
changer. La liste des codes est dans `contracts/machine-api.json` :

| Code | Statut | Sens |
|---|---|---|
| `contract_unsupported` | 426 | Majeure de contrat absente ou non servie ; la réponse porte `supported`. |
| `unauthorized` | 401 | En-tête `Authorization` absent, clé inconnue, révoquée ou expirée, machine supprimée ou désactivée. |
| `invalid_request` | 400 | Corps ou paramètres mal formés. |
| `session_not_found` | 400, ou 404 sur `training/status` | Séance inconnue, ou qui n'appartient pas à la machine authentifiée (même réponse dans les deux cas). |
| `session_not_pending` | 400 | `training/start` sur une séance qui n'attend plus son départ, sauf depuis 1.8 un départ déjà confirmé dont la machine n'a encore rien envoyé et sans arrêt demandé, dont la confirmation répétée reçoit 200 dans les 90 s qui suivent le départ daté par le serveur à la première confirmation. |
| `machine_not_found` | 400 | La machine a disparu entre l'authentification et l'écriture. |
| `request_failed` | 400 | Toute autre erreur levée pendant le traitement ; `message` porte son texte. |
| `rate_limited` | 429 | La machine a dépassé la limite de débit de la route ; la réponse porte `retryAfterMs` et l'en-tête `Retry-After` (contrat 1.4, [ci-dessous](#limitation-de-débit-et-taille-des-corps-anh-166)). |
| `payload_too_large` | 413 | Corps au-delà de la taille de la route, ou lot de plus de 600 points, 200 événements (contrat 1.4) ou 2 000 programmes (ANH-228), refusé avant d'être parcouru. |
| `feedback_not_eligible`, `feedback_session_not_ended`, `feedback_window_closed` | 400 | `training/events` seulement, depuis le contrat 1.7 : le retour du passager porté par un événement `feedback` est refusé (séance sans personne à bord, pas terminée, ou finie depuis plus de 24 h), [ci-dessous](#routes-utilisées-par-la-console-locale-raspberry-pisrccloud_syncpy). |
| `expired_before_start`, `machine_deleted_before_start`, `organization_changed_before_start`, `right_revoked_before_start`, `age_refused_before_start`, `hr_max_changed_before_start`, `rider_busy` ; depuis 1.6 : `rider_not_fit`, `fitness_expired`, `consent_missing` ; depuis 1.9, pour un lancement de banc seulement : `machine_busy` ; depuis 1.10 : `incident_open` ; depuis 1.12, pour un lancement auto seulement : `programme_changed` | 409 | `training/start` seulement (depuis le contrat 1.5) : le lancement, revérifié au moment où la machine l'arme, est refusé ; la séance est `failed` avec ce code, et la machine ne doit pas la faire tourner ([Revérification à l'armement](#revérification-à-larmement-anh-144)). |

Côté Pi, une absence de réponse devient `Unreachable`, toute réponse ≥ 400
devient `Refused`, et son code est journalisé. Pour ce que la console envoie
d'une séance, `answer_of` (`raspberry-pi/src/cloud_sync.py`) en tire l'une de
quatre suites : acquitté ; **retenu** (pas de réponse, 401, 403, 408, 425,
426, 429, 5xx : rien n'est reçu, rien n'est abandonné, la même requête est
refaite après 15 s) ; route inconnue (404 sans code) ; refusé (tout autre
cas, 409 compris, définitif quand le code est `invalid_request`, `session_not_found`,
`session_not_pending`, `machine_not_found` ou `payload_too_large`). Un 429
retient de plus sa route, côté console, jusqu'à la fin de l'attente qu'il
annonce. Détail :
[raspberry-pi.md](raspberry-pi.md#83-ce-que-chaque-réponse-fait-au-curseur).

**Corps** : les sept routes `POST` attendent un objet JSON. Un corps qui n'en
est pas un est refusé par **400** `invalid_request`, et rien n'est écrit :
du texte qui n'est pas du JSON (un objet tronqué compris), ou du JSON valide
qui n'est pas un objet (`null`, un nombre, une chaîne, un booléen, un
tableau). La clé est jugée d'abord, puis le contrat, puis, sur les routes
limitées, le débit (429) et la taille du corps (413), puis le corps : 401,
426, 429, 413, 400, dans cet ordre. Un test tient la règle pour chaque route `POST` du
routeur, celles qui s'y ajouteront comprises (`convex/httpRoutes.test.ts`).

Le heartbeat a une seule tolérance que les autres n'ont pas : un corps
**vide** y vaut un heartbeat sans champ (200). C'est ce qu'envoie le test de
connectivité de `raspberry-pi/README.md` (un `curl` sans corps), et ce
qu'envoyait au repos la console de l'ancien mode d'enregistrement. Il refuse
aussi, par le même 400 et avant d'enregistrer quoi que ce soit, un objet dont
l'un des trois champs stockés tels quels n'a pas son type : `batteryLevel` et
`wifiStrength` sont des nombres, `activeSessionId` une chaîne. Les autres
champs gardent leur règle, dite plus bas : un `live` mal formé est ignoré, un
`software_version` mal formé est effacé, un champ inconnu à la racine du corps
n'est pas lu.

### Limitation de débit et taille des corps (ANH-166)

Une machine ou un compte qui envoie trop est arrêté avant que ce qu'il envoie
soit lu ou écrit. Pas de serveur à tenir : c'est le composant Convex
[`@convex-dev/rate-limiter`](https://www.npmjs.com/package/@convex-dev/rate-limiter)
(version `0.3.2`, épinglée exactement dans `package.json`), monté par
`convex/convex.config.ts` sous le nom `rateLimiter`. Son état vit dans la
table de ce composant, hors du schéma de l'application : un seau à jetons par
limite et par clé. Un appel refusé n'y écrit rien ; seul un appel accepté
prend un jeton. Les limites sont nommées dans `convex/lib/rateLimits.ts`.

**Par machine** (clé : la machine authentifiée), en seau à jetons. Les
valeurs sont lues dans le contrat partagé (`contracts/machine-api.json`,
`rate_limits`), auquel les tests du Pi épinglent ses cadences : une console
qui fonctionne comme prévu ne les atteint jamais.

| Route | Limite | Réserve | Cadence de la console |
|---|---|---|---|
| `POST /api/machine/heartbeat` | 1 toutes les 5 s | 1 | toutes les 10 s |
| `GET /api/machine/training/poll` | 1 toutes les 2 s | 1 | toutes les 3 s au repos |
| `POST /api/machine/training/telemetry` | 2 lots toutes les 5 s | 2 | un lot toutes les 3 s au plus vite |
| `POST /api/machine/training/events` | 10 par seconde | 10 | une fois par étape du lien (1 s) |
| `POST /api/machine/records/upload-url` | 10 par seconde | 64 | 64 fichiers par étape du dépôt, 4 transferts à la fois |
| `POST /api/machine/training/local` | 1 par minute | 20 | une déclaration par séance démarrée à la machine ; rattrapage une séance à la fois, après l'envoi de la précédente |
| `POST /api/machine/profiles` | 1 toutes les 10 s | 5 | une fois par révision des programmes, et depuis 1.11 une fois par nouvel état du catalogue (au plus une réponse du catalogue par minute) ; pas de nouvel essai avant 15 s après un échec |
| `POST /api/machine/records/commit` | 10 par seconde | 64 | au plus un commit par réservation `upload-url`, 64 fichiers par étape du dépôt |
| `POST /api/machine/commissioning` | 1 toutes les 30 s | 2 | une fois par mise en service, qui dure plus de 30 s (ANH-115) |

Ces trois plafonds (ANH-228) suivent le trafic attendu d'une console : une
séance avec quelqu'un à bord dure des minutes (embarquement, rampe et plancher
médical du refroidissement). La réserve de 20 déclarations couvre une journée
de séances faites hors ligne ; le rattrapage n'en déclare qu'une à la fois,
après avoir envoyé la précédente. Au-delà, le 429 retient la route et la
console refait la même déclaration : rien n'est perdu et la séance continue
sous l'autorité du Pi. Un seau `training/local` vide retarde toutefois la
déclaration des séances démarrées à la machine. Le tableau de bord ne connaît
pas une séance non déclarée : son affichage, son arrêt depuis le tableau de
bord et l'envoi de sa fin attendent aussi. Sans attaquant, une console qui
rattrape plus de 20 séances d'un coup peut ainsi retarder la séance suivante
d'environ une minute, pouvant atteindre environ 75 s dans un cas limite :
l'attente de `retryAfterMs` dure 60 s au plus à compter de la réception du
429, mais les essais ont lieu toutes les 15 s ; une déclaration du rattrapage
déjà en vol au démarrage de la séance peut ainsi repousser la déclaration
de celle-ci à l'essai suivant. Les délais du réseau et de la boucle du lien
s'y ajoutent ; la séance
en cours est déclarée avant le rattrapage. Avec une clé volée qui garde ce
seau vide, ce retard peut durer jusqu'à sa révocation. L'arrêt local n'en
dépend jamais, et les routes d'arrêt et de fin elles-mêmes ne sont jamais
limitées. Une clé volée peut créer au plus 20 + 1 440 séances par jour, au lieu
d'un nombre illimité. Chaque envoi de `profiles` efface et réécrit les
programmes de la machine. Un dépôt qui fonctionne n'envoie jamais plus de
commits que de réservations, déjà limitées à 10 par seconde avec une réserve
de 64 (une étape du dépôt, `FILES_PER_STEP`) ; chaque commit peut planifier
une vérification des octets dans Storage.

Au-delà : **429** `{"error": "rate_limited", "message": "…", "retryAfterMs": <ms>}`
et l'en-tête `Retry-After` (en secondes, arrondi au-dessus). La limite est
prise après la clé et le contrat, et **avant** que le corps soit lu : une
rafale de requêtes énormes coûte une lecture de clé et un appel au composant
chacune, rien de plus. `retryAfterMs` est le délai avant lequel la même
requête serait encore refusée ; la console ne redemande pas la route avant
([raspberry-pi.md](raspberry-pi.md#86-ce-que-la-synchronisation-ne-peut-pas-coûter)).

Écart au ticket, à confirmer : le ticket demandait **10 réservations par
minute** pour `upload-url`. Le dépôt d'ANH-130, écrit depuis, réserve un
fichier par appel, et un programme de deux heures en compte environ 36 000
([enregistrement.md](enregistrement.md#dépôt-vérifié-dans-convex)) : à 10 par
minute, son dépôt prendrait 60 heures. La limite est donc de 10 par seconde
avec une réserve de 64 (une étape du dépôt), soit une heure pour une telle
séance. La valeur est une ligne du contrat partagé.

**Jamais limitées** : la demande d'arrêt (`GET /api/machine/training/status`),
pour qu'un arrêt passe toujours, et la fin d'une séance
(`POST /api/machine/training/end`). `POST /api/machine/training/start`
n'écrit que sur un lancement en attente de la machine, déjà borné par
`launchAutoSession`, et une confirmation répétée y lit au plus deux premiers
documents (un point, un événement) et les heartbeats de 90 s ; un 429 y
arrêterait une console d'avant 1.5 déjà armée.
`GET /api/machine/records/status` et `GET /api/machine/roster` ne font que
lire : rien n'est écrit et une requête sans clé valide, qu'on ne peut pas
limiter, coûte déjà autant. Une requête sans clé
valide est refusée (401) avant toute limite : Convex ne voit pas l'adresse de
l'appelant, il n'y a donc rien sur quoi limiter un appel anonyme. Chacun coûte
une lecture d'index.

**Taille des corps**, vérifiée avant toute lecture du JSON : d'abord
l'en-tête `Content-Length`, puis les octets reçus, la lecture s'arrêtant au
premier octet de trop (un `Content-Length` plus petit que le corps ne fait
rien passer). Au-delà : **413** `payload_too_large`, rien n'est écrit.

| Route | Corps | Éléments |
|---|---|---|
| `POST /api/machine/heartbeat` | 16 Kio (16 384 octets) | - |
| `POST /api/machine/training/telemetry` | 300 Kio (307 200 octets) | 600 points |
| `POST /api/machine/training/events` | 2,5 Mio (2 621 440 octets) | 200 événements |
| `POST /api/machine/profiles` | 4 Mio (4 194 304 octets) | 2 000 programmes |
| `POST /api/machine/commissioning` | 16 Kio (16 384 octets) | 32 contrôles |

Le nombre d'éléments est vérifié aussitôt le JSON lu, avant d'en examiner un
seul : 601 points, 201 événements ou 2 001 programmes reçoivent 413 (400
avant le contrat 1.4 pour les deux premiers).
Les tailles laissent passer le plus grand lot valide : 200 événements de
2 000 caractères écrits `\uXXXX` (6 octets chacun), comme la console écrit un
caractère non ASCII, tiennent sous 2,5 Mio ; 600 points aux nombres les plus
longs sous 300 Kio ; le plus grand heartbeat de la console (128 codes de
défaut du variateur) fait environ 8 Kio. Les programmes d'une console
viennent d'un catalogue signé de 500 000 octets au plus, où chacun prend au
moins 341 octets (ses 19 clés seules en prennent 322) : moins de 1 470
programmes, dont les mots, même écrits `\uXXXX`, et le rapport de 200 entrées
tiennent sous 4 Mio ; les tests du Pi l'épinglent
(`test_cloud_rate_limit.py`). Ces deux bornes (ANH-228), `max_body_bytes` et
`max_programmes` du contrat partagé, n'ajoutent ni champ ni code sur le fil :
la version du contrat ne change pas. Les autres routes `POST` n'ont pas
de taille propre ; seule la limite de Convex sur le corps d'une action HTTP
les borne (20 Mio selon sa documentation publique, non vérifiée ici).

**Bornes des événements** (revue d'ANH-129) : `seq` vaut au plus 999 999, ce
qui borne aussi le nombre d'événements d'une séance (un événement est un
`(sessionId, seq)`) ; `t` est un nombre entier de millisecondes.

**Par compte** (clé : le sujet du jeton Clerk) :

| Quoi | Limite |
|---|---|
| `training.launchAutoSession` | 5 par minute (et compté aussi dans la ligne suivante) |
| toute mutation publique qui écrit, et l'action `users.createPatient` | 60 par minute, ensemble |
| `training.requestStop` | **jamais limitée** : refuser un arrêt n'est jamais le côté sûr |

Au-delà, l'appel lève une `ConvexError`
`{code: "rate_limited", message, retryAfterMs}` ; le site l'affiche par le
texte `errors.rate_limited` de `messages/*.json`. Dans une mutation, le jeton
pris est rendu si la mutation échoue ensuite (la transaction entière est
annulée) : seule une écriture qui a lieu compte. Un appel sans identité n'en
prend pas : la fonction le refuse d'elle-même sans rien écrire. Dans l'action
`createPatient`, le jeton est pris avant l'appel à Clerk et reste pris.

Ce qui reste ouvert : le plafond de lignes de télémétrie par séance pour une
console qui ne dit pas l'âge de sa séance (contrat 1.0, aucune date n'y est
refusée) n'existe pas ; le débit par machine le borne seul. Le comportement
du composant n'a été vérifié qu'en mémoire (`convex-test`), contre aucun
déploiement.

### Routes utilisées par la console locale (`raspberry-pi/src/cloud_sync.py`)

| Méthode et chemin | Corps / paramètres | Réponse 200 | Cadence côté Pi |
|---|---|---|---|
| `POST /api/machine/heartbeat` | `{live, programsEnabled, activeSessionId?, software_version, contract_version, medical_parameters_version\|null, config_hash\|null, health?}` ; champs de santé détaillés au §2 (`batteryLevel`, `wifiStrength` acceptés, non envoyés) ; 16 Kio max | `{success: true, serverTime, server_contract_version}` | toutes les 10 s |
| `POST /api/machine/profiles` | `{storeRev, programsEnabled, profiles: [...]}` ; depuis 1.11, et `{catalogRevision\|null, accepted: [profileId], rejected: [{profileId, reason}]}` (200 entrées en tout, `reason` de 500 caractères au plus ; mal formés : 400 `invalid_request`, rien n'est écrit) ; depuis 1.12, et `profilesDigest`, 64 chiffres hexadécimaux minuscules (autre forme : 400 `invalid_request`), effacé quand il manque | `{count}` | quand la révision du magasin change, ou depuis 1.11 ce que la console dit du catalogue ; nouvel essai après 15 s ; limite 1 toutes les 10 s, réserve 5 |
| `GET /api/machine/programmes?since=<révision>` | `since` facultatif, entier de 0 ou plus (sinon 400 `invalid_request`) | `{status: "signed", payload, signature, server_contract_version}`, ou `{status: "not_configured", server_contract_version}` sans clé de signature utilisable ([ci-dessous](#le-catalogue-signé-contrat-111-anh-138)) | contrat 1.11 : au démarrage de la console, puis au plus une fois par minute, au repos seulement ; non limitée en débit |
| `GET /api/machine/operators` | - | `{status: "signed", payload, signature, server_contract_version}`, ou `{status: "not_configured", server_contract_version}` sans clé de signature utilisable ([ci-dessous](#la-liste-des-opérateurs-signée-contrat-113-anh-152)) | contrat 1.13 : au démarrage de la console, puis au plus une fois par minute, au repos seulement ; non limitée en débit |
| `GET /api/machine/config` | - | `{status: "signed", payload, signature, server_contract_version}`, ou `{status: "not_configured", server_contract_version}` sans clé de signature utilisable ([ci-dessous](#la-configuration-signée-contrat-115-anh-141)) | contrat 1.15 : au démarrage de la console, puis au plus une fois par minute, au repos seulement ; non limitée en débit |
| `POST /api/machine/config/applied` | `{revision, hash}`, ou `{revision, hash, refusal}` pour une révision que la console refuse (`refusal` de 1 à 500 caractères, comptés en points de code) | `{status: "applied"\|"refused"\|"unchanged", server_contract_version}` ; 400 `invalid_request` pour un corps mal formé, une révision inconnue de la machine, une autre empreinte, ou une révision jamais approuvée sur le site (un brouillon, ou une révision refusée avant toute approbation) : ce que dit la machine ne fait jamais appliquer une révision qui n'a pas été approuvée | contrat 1.15 : après chaque application, ou chaque refus ; limite 1 toutes les 10 s, réserve 5 |
| `POST /api/machine/commissioning` | `{ranAt, operator, attestation: {operator, statement, at}, stoSource, controls: [{id, state, detail}], drive: {tfrHz, hspHz, lspHz, accS, decS}\|null, bitalinoAddress\|null, softwareVersion, medicalParametersVersion\|null, configHash\|null}` (depuis 1.18) | `{recordId, verdict, findings, signed, server_contract_version}` ; 409 `commissioning_refused`, rien d'écrit ([ci-dessous](#la-mise-en-service-dune-machine-contrat-118-anh-115)) | une fois par mise en service, que lance un opérateur à la console |
| `GET /api/machine/roster` | - | `{riders: [{userId, name, hrMax\|null, birthYear\|null, fit, fitnessValidUntil\|null, consent, fitnessQuestionnaireVersion\|null}]}` (`getRoster`, [`roster` du contrat 1.6](../contracts/machine-api.json)) | au démarrage de la console, puis toutes les 60 s sans séance en cours ; non limitée en débit. La console garde la liste en mémoire seulement, au plus 15 min sans nouvelle réponse, et la vide sur un 401 ou un 403 ([raspberry-pi.md, 4.5](raspberry-pi.md#45-le-passager--la-liste-du-tableau-de-bord-anh-84)) |
| `GET /api/machine/training/poll` | - | `{session: null, incidents_open_high, drive_interventions_due, server_contract_version}` ou `{session: {sessionId, mode: "auto", profileId, totalDurationS\|null, subjectId, subjectLabel, subjectHrMax, subjectAge\|null, operatorName, profilesDigest\|null}, incidents_open_high, drive_interventions_due, server_contract_version}` (`profilesDigest` depuis 1.12, à toute console : l'empreinte de la liste d'où le lancement a été fait) ou, depuis 1.9 et seulement à une console qui l'annonce, `{session: {sessionId, mode: "bench", occupancy: "ballast", ballastKg\|null, notes\|null, operatorName}, incidents_open_high, drive_interventions_due, server_contract_version}`. `incidents_open_high` (depuis 1.10, ANH-145, à toute console) : le nombre d'incidents de gravité haute de la machine ouverts ou analysés, que le pré-vol lit. `drive_interventions_due` (depuis 1.16, ANH-149, à toute console) : le nombre de défauts variateur de la machine qui attendent leur intervention au carnet de bord | toutes les 3 s, sans séance en cours ni lancement en attente, quels que soient les programmes depuis 1.9 (un lancement auto que la console ne prend pas est laissé comme s'il n'était pas là) |
| `POST /api/machine/training/start` | `{sessionId, startedAt?, sessionAgeMs?, profilesDigest?}` (`profilesDigest` depuis 1.12 : l'empreinte de la liste que la machine tient ; une valeur qui n'est pas du texte n'est pas lue) | `{success: true}`, aussi pour une confirmation répétée d'un départ déjà confirmé dont la machine n'a encore rien envoyé et sans arrêt demandé, dans les 90 s qui suivent le départ daté par le serveur à la première confirmation (contrat 1.8) ; **409** `{error: <refus à l'armement>, message}` si le lancement revérifié est refusé (contrat 1.5) | après la confirmation de l'opérateur et avant l'armement ; seul un 2xx autorise l'armement, et sur un 409 la console n'arme pas et n'envoie pas de fin. Les deux champs sont facultatifs. Jamais limitée en débit |
| `POST /api/machine/training/local` | `{localRef, kind: "auto"\|"manual", startedAt, sessionAgeMs?, operatorName, operatorId? (1.13), profileId?, profileName?, zoneLowBpm?, zoneHighBpm?, totalDurationS?, subjectHrMax?, occupancy?, userId?, subjectLabel?}` | `{sessionId}` | avant tout autre envoi d'une séance démarrée à la machine, et de nouveau tant qu'elle n'est pas acquittée (après un redémarrage de la console aussi) ; idempotent par `localRef`, qui est la référence de l'enregistrement local ; limite 1 par minute, réserve 20 |
| `GET /api/machine/training/status?sessionId=…` | - | `{status, active, stopRequested, server_contract_version}` ; 404 si inconnue. Répond quel que soit le contrat annoncé. | toutes les 3 s pendant une séance |
| `POST /api/machine/training/telemetry` | `{sessionId, points: [{t, elapsedS, phase, bpm?, motorRpm, outputRpm, setpointMotorRpm, gLoad, safetyAction}]}` (600 points et 300 Kio max) | `{stored, duplicates, rejected}` | lots de 300 points max : toutes les 5 s pour une séance à jour, toutes les 3 s pour ce qui est en retard |
| `POST /api/machine/training/events` | `{sessionId, events: [{seq, t, kind, detail, actor}]}` (200 événements et 2,5 Mio max, 2000 unités UTF-16 de texte par événement) ; depuis 1.7, ou un seul événement `kind: "feedback"` (retour du passager) | `{stored, duplicates, rejected}` ; `{stored: 1, duplicates: 0, rejected: 0}` pour un retour enregistré | avec la télémétrie, 200 événements max par envoi ; un retour à part, à un serveur qui annonce 1.7 ou plus |
| `POST /api/machine/training/end` | `{sessionId, failed, reason, endedAt?}` | `{success: true}` | quand l'enregistrement de la séance est fermé et sa télémétrie acquittée ; sans `endedAt` pour un lancement que la machine a refusé |

Détails du contrat :

- **`live`** n'est pris en compte que s'il est bien formé (`runMode`, `phase`,
  `safetyAction` chaînes ; vitesses et `gLoad` nombres ; `bpm` nombre ou absent).
  Sinon seul le heartbeat est enregistré.
- **Statut de la machine** : chaque heartbeat met `online`, ou `in_session` si
  `activeSessionId` est présent.
- **Séance nommée** : si `activeSessionId` nomme une séance `interrupted` de
  cette machine, elle redevient `active` (`interruptedAt` effacé). Une séance
  d'une autre machine n'est pas touchée.
- **Versions** : chaque heartbeat écrit `machines.softwareVersion` (le champ
  `software_version` s'il est bien formé : 64 caractères au plus, lettres,
  chiffres, `.`, `_`, `+`, `-` ; sinon le champ est effacé),
  `machines.contractVersion` (l'en-tête `X-Anheart-Contract`, qui vient d'être
  vérifié, et non la copie `contract_version` du corps) et
  `machines.lastVersionSeenAt`. Il retient aussi
  `medical_parameters_version` dans `machines.medicalParametersVersion` : une
  version bien formée est gardée comme chaîne, `null` est gardé comme annonce
  explicite de paramètres non signés, et un champ absent ou mal formé ne donne
  pas de version. Une console antérieure à la PR #103 envoie aussi `null` :
  elle est classée non signée et le refus de lancement est correct, mais le
  libellé « mode banc » ne la décrit pas. `medicalParametersStatus` et
  `medicalParametersReferenceVersion` sont calculés ensuite à la lecture.
  Depuis 1.15 (ANH-141), `config_hash` est écrit dans `machines.configHash` :
  64 chiffres hexadécimaux minuscules gardés, `null` gardé (une console sur
  son `.env`), autre forme ou absent effacé.
- **Serveur d'un autre contrat** : `server_contract_version` vaut la version
  servie par Convex. Le Pi n'arme rien d'une réponse dont la majeure n'est
  pas la sienne ; il termine le lancement par `/training/end` avec la raison
  `refusee par la machine : serveur incompatible (contrat X vs Y)`.
- **Arrêt demandé** : le Pi pose la question `status` toutes les 3 s par une
  tâche à part, qui n'attend derrière aucun envoi. Si `status` répond
  `stopRequested: true` ou
  `active: false`, le Pi fait un arrêt ordinaire sur la rampe réglée, attribué
  à l'opérateur « tableau de bord », **quelle que soit la version** annoncée
  par la réponse (même majeure, autre majeure, absente ou illisible). Ces deux
  champs ne peuvent provoquer qu'un arrêt ordinaire : les croire est le côté
  sûr. Rien d'autre n'est retenu d'une réponse d'une autre majeure : rien n'y
  peut lancer, reprendre ou réarmer quoi que ce soit.
- **Lancement refusé par le Pi** : le Pi termine la séance `pending` par
  `/training/end` avec `failed: true` et une raison qui commence par
  `refusee par la machine : `, sans `endedAt` : le serveur date ce refus. Un
  lancement ni démarré ni refusé en 60 s est terminé avec « la boucle n'a ni
  demarre ni refuse » ; la console ne l'arme plus ensuite et ne redemande pas
  son départ (ANH-240).
- **Départ non pris** : si `/training/start` reçoit autre chose qu'un oui, le
  Pi arrête la séance qu'il vient d'armer, tout de suite et une fois. Cela
  vaut pour un refus (séance annulée sur le site entre le poll et
  l'armement, 400 `session_not_pending` ; lancement refusé à l'armement,
  409, contrat 1.5) comme pour une réponse retenue (426, 401, 403, 5xx) : une
  séance lancée du site ne tourne pas là où le site ne pourrait pas
  l'arrêter. Une console antérieure à 1.5 lit le 409 de la même façon : son
  code lui est inconnu, son indicateur de liaison montre alors un instant une
  réponse qu'il ne reconnaît pas, mais la confirmation est refusée et la
  séance arrêtée. Vérifié sur le code de la console (`answer_of` donne un
  refus pour un 409, `_confirm` arrête la séance sur tout refus), pas sur
  une machine. Retenue, la confirmation reste due et est refaite. Seule
  l'absence de réponse exploitable (réseau coupé, délai dépassé, réponse 2xx
  qui n'est pas un objet JSON) laisse tourner la séance, sous le superviseur
  local. La confirmation part dès que la séance est armée, par la même tâche
  que la question d'arrêt : elle n'attend aucune lecture d'enregistrement, ni
  la retenue de 15 s posée par une autre requête restée sans réponse.
- **Fin** : `failed` vaut `false` pour `programme_complete` et `operator_stop`,
  `true` pour `emergency_stop`, `safety_verdict`, `tick_exception`, `shutdown`,
  et pour `interrupted` : la raison d'une séance dont la console a été tuée
  avant la fin, envoyée après son redémarrage. La raison est celle de
  l'enregistrement local, suivie du texte de l'arrêt quand il y en a un
  (`operator_stop: <texte>`).
- **Un lot peut être envoyé deux fois.** `training/telemetry` et
  `training/events` n'écrivent un point (`(sessionId, t)`) ou un événement
  (`(sessionId, seq)`) qu'une fois. La réponse compte chaque élément du lot
  dans exactement une case : `stored` (écrit par cet appel), `duplicates`
  (déjà là, laissé tel quel, avec la date de sa première réception) ou
  `rejected` (daté hors de la séance, non écrit). Un 200 acquitte donc tout
  le lot : la machine n'a rien à renvoyer, et renvoyer ne coûte rien.
- **Pas de limite « données trop anciennes ».** Aucune route d'entraînement
  ne refuse un point parce qu'il est vieux : une séance d'il y a une semaine
  s'envoie entière. Pour une console qui ne dit pas l'âge de sa séance,
  **aucune date n'est refusée** et `rejected` vaut toujours 0. La seule borne
  est de cohérence, elle ne vaut que pour une séance dont la machine dit
  l'âge, et elle se lit sur l'horloge **de la machine**
  ([Deux horloges](#deux-horloges)) : hors de ses bornes un point ou un
  événement est compté `rejected`, sans refuser le lot.
- **Dates** : `startedAt` (dans `training/local` et `training/start`) est le
  début tel que la machine l'a daté ; `sessionAgeMs`, facultatif, le temps
  écoulé depuis, compté sur son horloge monotone. Une valeur qui n'est pas un
  nombre n'est pas lue. C'est la présence de `sessionAgeMs` qui change ce que
  le serveur fait des dates : [Deux horloges](#deux-horloges). La console de
  ce dépôt l'envoie toujours quand elle peut le compter.
- **Événements** : `seq` entier de 0 à 999 999, `t` nombre entier (de
  millisecondes), `kind` de 64
  caractères au plus (minuscules, chiffres, `_`, une lettre d'abord), `detail`
  de 2000 unités UTF-16 au plus (`length` d'une chaîne JavaScript : un emoji en
  compte deux ; la console coupe ses textes ainsi), `actor` de 1 à 64 caractères parmi lettres,
  chiffres, `_` et `-`. Un événement mal formé refuse tout le lot (400
  `invalid_request`, « Malformed event »), comme un point mal formé.
- **Retour du passager** (contrat 1.7, ANH-146, entrée `feedback_events` de
  [`contracts/machine-api.json`](../contracts/machine-api.json)) : un
  événement `kind: "feedback"` de forme inchangée, dont `detail` porte le
  JSON strict `{nauseaScore, dizzinessScore, comfort, freeText?}` (clés
  fermées, échelle de [`contracts/feedback.json`](../contracts/feedback.json)).
  `seq`, `t` et `actor` sont vérifiés comme pour tout événement, puis
  ignorés. La route le détourne vers `sessionFeedback.storeMachineFeedback`
  (`submittedBy: "operator"`) et ne l'écrit **jamais** dans
  `training_events`. Il voyage seul : un retour mêlé à un autre événement, ou
  deux retours dans la même requête, sont refusés (400 `invalid_request`, « A
  feedback event travels alone ») ; un `detail` illisible ou hors échelle
  aussi (400 `invalid_request`, « Malformed feedback »), sans citer de
  valeur. Une séance d'une autre machine répond `session_not_found` ; une
  séance sans personne à bord, non terminée ou finie depuis plus de 24 h,
  `feedback_not_eligible`, `feedback_session_not_ended` ou
  `feedback_window_closed`. Retour enregistré : 200
  `{stored: 1, duplicates: 0, rejected: 0}`.
- **Réseau perdu, serveur d'un autre contrat, console redémarrée** : la
  séance continue sous le seul superviseur local, et rien de ce qu'elle doit
  au tableau de bord n'attend en mémoire. C'est dans son enregistrement sur
  le disque du Pi, relu depuis un curseur : au retour du lien, la console
  envoie ce qui manque, la séance en cours d'abord, puis les précédentes de
  la plus ancienne à la plus récente, sans limite d'ancienneté ni de nombre
  ([raspberry-pi.md §8](raspberry-pi.md#8-la-synchronisation-avec-le-tableau-de-bord)).

### Lancement lié à la liste de programmes (contrat 1.12)

Un lancement auto nomme un programme par son identifiant ; un même
identifiant peut désigner un autre contenu sur la machine quand elle l'arme
(un catalogue d'un autre déploiement signé par la même clé, accepté au repos
avant que son poll apporte le lancement ; une mise à jour de l'image qui
change un programme de secours). L'écran de confirmation de la console n'en
montre que le nom. Depuis 1.12 :

- la console envoie avec ses programmes `profilesDigest`, l'empreinte
  SHA-256 du contenu entier de sa liste (`digest_pattern` du contrat), la
  même que le `digest` de son `GET /api/profiles` ; `syncProfiles` la garde
  sur la machine avec les lignes de `machine_profiles` qu'elle désigne ;
- `launchAutoSession` enregistre sur le lancement l'empreinte de la machine
  à cet instant (`sessions.profilesDigest`), et le poll la rend avec le
  lancement auto (`null` pour un lancement fait sans) ;
- au départ, la console envoie l'empreinte de la liste qu'elle tient ;
  `markTrainingStarted` refuse 409 `programme_changed` un lancement fait d'une
  autre liste, ou dont une seule des deux empreintes est connue
  (`programmeChanged`), après tous les autres contrôles. La séance est
  échouée avec ce code, que le site traduit, et il faut la relancer ;
- un lancement de banc ne porte aucun programme : rien ne change pour lui.

Ni le poll ni la tâche de chaque minute ne jugent l'empreinte : seule la
machine sait ce qu'elle tient au moment du départ.

### Le catalogue signé (contrat 1.11, ANH-138)

`GET /api/machine/programmes` porte vers les machines les programmes
`published` du catalogue Anheart ([programmes.md](programmes.md)), sous une
signature que la console vérifie avant de les lire. Définition partagée :
l'entrée `programme_catalog` de
[`contracts/machine-api.json`](../contracts/machine-api.json).

- **Ce qui est signé.** `payload` est un texte JSON,
  `{catalogRevision, unchanged, programmes}`, construit par
  `programmes.publishedCatalog` (`catalogPayload`, `convex/lib/programmes.ts`)
  et envoyé tel quel : ce sont ses octets UTF-8 exacts que `signature`
  (Ed25519, base64) signe, sans forme canonique à recalculer. Chaque
  programme y a la forme du document de profil de la console (les clés de
  `profile_to_document`, `raspberry-pi/src/training/plan.py`), avec
  `medical_parameters_version` ; triés par `profile_id`.
- **La révision.** `catalogRevision` est la somme des `revision` des
  programmes du catalogue, plus un par programme retiré : un de plus à chaque
  publication et à chaque retrait, les deux seuls changements de ce qui est
  publié. `since` égal à cette révision : `unchanged: true` et `programmes`
  vide, signé lui aussi. `since` absent ou différent : la liste entière.
  `catalogRevision` 0 veut dire que rien n'a jamais été publié : la console
  ne le prend pas pour un catalogue et garde ses programmes de secours.
  Poser la clé sur un déploiement où rien n'est publié ne vide donc aucune
  console.
- **La taille.** Le texte signé fait au plus `max_payload_bytes` octets
  (500 000 octets) : `programmes.publish` refuse un programme qui le ferait
  dépasser (`programme_catalog_too_large`), et la réponse entière reste
  sous le Mio qu'une console lit ; une réponse plus grande est refusée par
  la console, qui l'écrit dans son journal de bord.
- **Les identifiants réservés.** Aucun programme du catalogue ne prend
  l'identifiant d'un programme de secours de la console (`standard_30_min`,
  `standard_45_min`) : `create` et `updateDraft` le refusent
  (`programme_id_taken`), et `validate` et `publish` le vérifient de
  nouveau, pour un brouillon écrit avant cette réserve. Un même identifiant
  ne désigne donc jamais deux programmes différents d'une machine à l'autre.
- **La clé.** La clé privée est dans la variable d'environnement Convex
  `ANHEART_CATALOG_SIGNING_KEY` (PKCS #8, en PEM ou en base64 sur une
  ligne), jamais dans le dépôt ; sa moitié publique est
  `raspberry-pi/config/anheart_catalog.pub` dans l'image de chaque console
  ([secrets.md](secrets.md#34-clés-de-signature)). Sans variable, la route
  répond `{status: "not_configured"}` et ne lit rien ; avec une valeur qui
  n'est pas une clé Ed25519, la même réponse et une erreur dans les journaux
  de Convex. Dans les deux cas la console n'a rien reçu et garde ses
  programmes. Depuis le 21 novembre 2026, la variable est posée sur le
  développement et la production, la même clé sur les deux.
- **Ce qui n'est pas signé** (`status`, `server_contract_version`) ne peut
  qu'empêcher une mise à jour : rien hors du texte signé ne fait accepter un
  programme.
- **Ce que la machine en dit.** La console revalide chaque programme avec ses
  propres règles ([raspberry-pi.md, 8](raspberry-pi.md#8-la-synchronisation-avec-le-tableau-de-bord)),
  puis envoie `POST /api/machine/profiles` avec `catalogRevision`, `accepted`
  et `rejected`. `syncProfiles` remplace `machine_profiles` par `profiles`,
  comme avant, et garde `{revision, rejected}` dans
  `machines.programmeCatalog`. La fiche machine affiche chaque programme
  refusé, « refusé par la machine : » suivi de la raison, et « programmes de
  secours » quand `catalogRevision` est `null`. Un programme refusé n'est
  pas dans `machine_profiles` : il n'est pas lançable. Chaque `reason` fait au
  plus 500 caractères et chaque `profileId` 64, comptés en points de code
  Unicode comme la console les compte (un emoji vaut un) ; au-delà, 400
  `invalid_request`.
- **Ce que Convex ne juge pas.** Convex valide un programme avec la
  version médicale courante du serveur, sans connaître le fichier médical
  de chaque console : des paliers cardiaques ou un plafond qui ne sont pas
  ceux d'une machine n'apparaissent que sur sa fiche, « refusé par la
  machine : » suivi de la raison.

### La liste des opérateurs signée (contrat 1.13, ANH-152)

`GET /api/machine/operators` porte vers la machine la liste de qui peut se
connecter à sa console et depuis quelles tablettes, sur le canal du
catalogue : même clé `ANHEART_CATALOG_SIGNING_KEY`, même clé publique dans
l'image, même enveloppe `{status: "signed", payload, signature}` ou
`{status: "not_configured"}`. Définition partagée : l'entrée `operator_list`
de [`contracts/machine-api.json`](../contracts/machine-api.json).

- **Ce qui est signé.** `payload` est le texte JSON
  `{kind: "operator_list", machineId, issuedAt, operators, devices}`
  construit par `consoleAccess.operatorList` (`operatorListPayload`,
  `convex/lib/consoleAccess.ts`). `kind` sépare les deux usages de la clé :
  la console refuse un catalogue présenté comme une liste, et l'inverse.
  `operators` : chaque opérateur activé, dont le code est posé, et qui est
  encore admin ou gestionnaire actif de l'organisation de la machine,
  `{userId, name, code}`, trié par `userId` ; `name` est le nom du compte,
  100 caractères au plus, que la console affiche sur son écran de connexion.
  `devices` : chaque tablette non révoquée, `{deviceId, name, tokenSha256}`.
- **La date.** `issuedAt` est l'horloge de l'action au moment de la réponse.
  La console refuse une liste plus ancienne que la sienne : une réponse
  ancienne rejouée ne réactive pas un opérateur désactivé. Une restauration
  de Convex depuis une sauvegarde ne rajeunit pas l'horloge : la liste
  suivante est acceptée.
- **Pas de révision.** La liste est petite (100 opérateurs et 20 tablettes
  au plus, 200 000 octets au plus) et entière à chaque réponse : la console
  compare ce qu'elle reçoit à ce qu'elle tient et n'écrit que ce qui change.
  Le départ d'un membre de l'organisation (fin de son appartenance, compte ou
  organisation supprimés, rôle qui n'est plus admin ni gestionnaire, par
  Clerk, par un admin ou par le jeton de connexion) désactive ses lignes
  `machine_operators` de cette organisation et efface son code
  (`releaseOperator`, sans auteur dans `disabledBy` ; l'audit
  `machine_operator.released` ne porte que le nombre de lignes, au nom de qui
  a changé l'appartenance) : revenu, il lui faut
  une nouvelle activation par un admin et un nouveau code, jamais les
  anciens. La liste suivante ne le tient plus. Toute écriture d'une
  appartenance passe par `convex/lib/memberships.ts` (webhook Clerk,
  `updateUserRole`, le reflet du jeton dans `getOrCreateUser`, les
  invitations, `deleteUser`, les migrations), qui fait ce retrait ; un test
  (`convex/memberships.test.ts`) refuse tout autre module qui écrirait la
  table.
- **Ce qu'un tiers qui tient la liste peut faire.** Le texte n'est pas
  secret au sens d'une clé, mais il ne sort que vers la machine authentifiée
  par sa clé. Qui le tient (la clé de la machine volée, le disque du Pi lu)
  peut essayer hors ligne le million de codes à 6 chiffres contre chaque
  haché : scrypt avec N = 32 768, r = 8 (32 Mio par essai) ralentit cet
  essai, il ne l'empêche pas. Sur un processeur de bureau c'est de l'ordre
  de quelques heures par opérateur, moins sur du matériel dédié. Le code
  trouvé n'ouvre que la console d'une machine où l'opérateur est activé, et
  il faut encore un jeton de tablette de cette machine. Le verrouillage après
  5 échecs ne protège que les essais en ligne, sur la console. D'où les
  règles : un code ne sert qu'à la console, jamais ailleurs ; une clé de
  machine qui a fui se révoque
  ([secrets.md, 3.1](secrets.md#31-clé-de-la-machine)) et les opérateurs de
  cette machine changent leur code.
- **Non limitée en débit**, comme le roster et le catalogue : lecture seule,
  demandée au plus une fois par minute, au repos.

### La configuration signée (contrat 1.15, ANH-141)

`GET /api/machine/config` porte vers la machine sa révision de configuration
en vigueur ([`machine_configs`](#machine_configs--la-configuration-des-machines-anh-141)),
sur le canal du catalogue : même clé `ANHEART_CATALOG_SIGNING_KEY`, même clé
publique dans l'image, même enveloppe. Définition partagée : l'entrée
`machine_config` de [`contracts/machine-api.json`](../contracts/machine-api.json),
et les clés dans [`contracts/machine-config.json`](../contracts/machine-config.json).

- **Ce qui est signé.** `payload` est le texte JSON
  `{kind: "machine_config", machineId, issuedAt, validationLevel, revision, hash, values}`
  construit par `machineConfigs.signedConfig` (`machineConfigPayload`,
  `convex/lib/machineConfig.ts`). `values` est lui-même un texte : le JSON
  canonique de la révision tel qu'il a été haché à la proposition, que la
  console hache de nouveau sans jamais le réécrire, de sorte que les deux côtés
  ne dépendent d'aucune façon d'écrire un nombre. `revision`, `hash` et
  `values` valent `null` tant que rien n'est approuvé : la console garde alors
  ce qu'elle a.
- **Le niveau.** `validationLevel` est le niveau effectif du registre au
  moment de la réponse : la console refuse `PROGRAMS_ENABLED=true` sous
  `auto` et `OCCUPANCY_OCCUPIED_ENABLED=true` sous `occupied`, deuxième
  barrière après l'approbation (EX-5).
- **La date.** `issuedAt`, l'horloge de l'action ; la console refuse un texte
  plus ancien que celui qu'elle tient, et une révision plus ancienne que celle
  qu'elle a appliquée.
- **Ce que la console en fait** ([raspberry-pi.md, 12.7](raspberry-pi.md#127-la-configuration-tenue-par-le-tableau-de-bord-anh-141)).
  Elle revalide les valeurs avec ses règles et
  ses clés locales, applique au repos une révision qui ne change que des clés
  d'exploitation, et ne fait passer une clé de sûreté qu'après la confirmation
  physique d'un opérateur connecté. Elle garde la réponse signée dans
  `data/config.applied.json`, la vérifie de nouveau à chaque démarrage, et
  redémarre au repos pour l'appliquer. Elle le dit par
  `POST /api/machine/config/applied` ; un refus revient avec sa raison, que la
  fiche de la machine affiche (« refusée par la machine : »).
- **Non limitée en débit**, comme le catalogue et la liste des opérateurs.
  L'accusé d'application l'est (1 toutes les 10 s, réserve 5).

### L'appairage d'une console (contrat 1.17, ANH-115)

`POST /api/machine/pair {code, serialPi}`, sans clé, avec l'en-tête du
contrat ([entrée `machine_pairing`](../contracts/machine-api.json)).

- **Le code.** Demandé sur le site par un admin de l'organisation de la
  machine ou l'admin Anheart (`pairingCodes.issuePairingCode`, §5), pour la
  machine dont le registre nomme le numéro de série du Pi. Huit caractères de
  l'alphabet de Crockford (`0-9` et `A-Z` sans I, L, O ni U, 40 bits), tirés
  par `randomBytes` (les 5 bits bas d'un octet chacun : 32 divise 256, aucun
  biais), montrés en deux groupes `XXXX-XXXX`, une seule fois. Le serveur ne
  garde que leur scrypt salé (N = 2^15, r = 8, p = 1 : 32 Mio et quelques
  dizaines de millisecondes par empreinte, dans les limites d'une action Node,
  et bien au delà des 30 minutes d'un code pour qui voudrait les essayer tous
  sur une copie de la table). Lu en majuscules, sans espaces ni tirets, O lu
  0, I et L lus 1.
- **Dans l'ordre.** Le seau global d'abord (20 par minute pour tous les
  appelants ensemble, 429 `rate_limited`), avant que rien de la requête ne
  soit lu ; puis l'en-tête du contrat (426), la taille (1 024 octets, 413) et
  la forme (400 `invalid_request`). Convex ne donne aux actions HTTP aucune
  adresse de client sûre : aucune limite par adresse.
- **Le verdict, puis la réclamation.** L'action Node `verifyPairing` lit les
  codes ouverts du numéro de série, en garde un non expiré à sa propre
  horloge, calcule scrypt du code envoyé avec son sel et compare en temps
  constant (`timingSafeEqual`). Puis une seule mutation, `claimPairing`, relit
  ce code et refait les contrôles : ouvert, non expiré, moins de cinq échecs.
  Un code faux compte un échec (le cinquième brûle le code) ; un code juste le
  réclame. Deux verdicts sur le même code s'appliquent l'un après l'autre,
  chacun sur ce que le précédent a laissé : deux codes faux simultanés ne
  passent pas la limite, et une réclamation qui croise une révocation est
  refusée si la révocation est passée la première.
- **Le même refus, le même scrypt.** Numéro inconnu ou sans code ouvert, code
  faux, expiré, déjà utilisé, remplacé, révoqué ou brûlé : 401
  `pairing_refused`, le même corps. Un numéro sans code ouvert coûte la même
  lecture et le même scrypt (sur un sel qui ne correspond à rien) : la réponse
  ne dit pas quels numéros ont un code. La durée peut encore le dire, de peu :
  pour un numéro connu, la mutation lit et écrit le code (un échec compté),
  pour un numéro inconnu elle rend la main aussitôt, quelques millisecondes
  contre les dizaines du scrypt.
- **La réclamation.** Machine encore utilisable, de la même organisation, et
  dont le registre nomme toujours ce Pi, sinon refusée. Une nouvelle clé par
  la rotation d'ANH-165 sans chevauchement : toutes les autres clés valides de
  la machine sont révoquées aussitôt, un Pi neuf ou réinstallé remplaçant
  l'ancien. La réponse 200 `{machineId, apiKey, keyPrefix, convexUrl,
  server_contract_version}` porte `Cache-Control: no-store` ; `apiKey` y est
  donnée une fois, et nulle part ailleurs : ni ligne, ni journal, ni audit
  (`convex/machinePairing.test.ts`). `convexUrl` est l'adresse du
  déploiement. Perdue avant que la console ne l'écrive : demander un autre
  code, qui donne une autre clé et révoque celle qui s'est perdue.
- **Audit.** `machine_pairing.issued`, `machine_pairing.revoked` (révoqué, ou
  remplacé encore ouvert), `machine_pairing.burned`, `machine_pairing.claimed`,
  puis `machine_key.created` et `machine_key.revoked` de la rotation. Jamais le
  code, son sel, son empreinte ni la clé.

### La mise en service d'une machine (contrat 1.18, ANH-115)

`POST /api/machine/commissioning`, avec la clé de la machine, une toutes les
30 s, deux d'avance, 16 Kio au plus (`machine_commissioning` du
[contrat](../contracts/machine-api.json)). La console envoie ce qu'elle a
jugé et lu à sa mise en service, au repos, capsule vide : qui l'a lancée et
l'attestation de l'arrêt d'urgence (son auteur, sa phrase exacte, sa date), la
source STO, chaque contrôle `{id, state, detail}`, les cinq paramètres du
variateur relus (ou `null`), l'adresse du BITalino et les versions. Une mise
en service rouge est envoyée aussi : elle est une preuve.

- **Le rapport** (`parseCommissioningReport`). Chaque champ du contrat, rien
  d'autre. Les dates sont des millisecondes entières de `min_date_ms`
  (2026-01-01 UTC, avant toute console de ce logiciel) à 8,64e15 (la plus
  grande date que JavaScript tient). L'attestation, donnée une fois par
  démarrage, peut précéder de plusieurs heures la fin des contrôles, mais
  pas les suivre ; datée avant `min_date_ms`, elle a été donnée quand
  l'horloge de la console n'était pas à l'heure (un Pi n'a pas d'horloge à
  lui) et ne dit rien de quand. La fin des contrôles ne dépasse pas
  l'horloge du serveur de plus d'une minute (`clock_skew_ms`) : celle de la console,
  tenue par un service de temps est à 5 s près (son contrôle `clock`, que le
  rapport porte), et une minute couvre ce bord, la latence du lien et
  l'erreur du serveur. Elle n'est pas plus ancienne que dix minutes
  (`max_age_ms`) : la console date la fin après sa passe et la relecture du
  variateur, juste avant d'envoyer, et n'envoie qu'une fois, sans file
  d'attente ni nouvel essai (une route que son lien retient après un 429 est
  répondue aussitôt, rien n'est envoyé, ni alors ni plus tard), une requête
  de quelques secondes (le délai de 3 s du lien borne chacune de ses phases,
  pas le tout). L'âge est donc la latence de cette requête et l'erreur de
  l'horloge de la console, quelques secondes avec une horloge tenue ; dix
  minutes laissent de la marge à un lien lent et refusent un rapport gardé
  puis envoyé plus tard. Une console dont l'horloge retarde de plus de dix
  minutes sur celle du serveur est refusée. Ce que la carte offre après un
  échec est une nouvelle mise en service, avec sa propre fin. Aucun texte ni identifiant
  ne porte un caractère des catégories Unicode `forbidden_categories` : Cc
  (les contrôles), Cf (les caractères de format : marques, remplacements et
  isolats de direction, largeur nulle, trait d'union conditionnel,
  opérateurs invisibles, étiquettes), Zl et Zp (les séparateurs de ligne et
  de paragraphe) : une fiche est lue par des personnes, rien n'y cache ni n'y
  réordonne ce qu'elle montre. Sinon 400 `invalid_request`, rien d'écrit.

- **La référence.** La fiche variateur courante du registre, son fichier
  (`storageId`) et ses valeurs tapées, l'adresse du BITalino et la version
  logicielle qu'attend le registre (`machineCommissioning.reference`) : le
  texte signé nomme la fiche à laquelle il a été comparé. Sans fiche portant
  ses valeurs : 409 `commissioning_refused`, rien d'écrit. Une mise en service
  de la machine de même fin (`ranAt`) déjà enregistrée : 409 aussi, un rejeu.
- **Les personnes.** Celui qui l'a lancée et celui qui a attesté l'arrêt
  d'urgence sont tous deux sur la liste d'opérateurs de la machine à
  l'instant de l'envoi (`onOperatorList`, la règle de `operatorList`) :
  activés, un code posé, admin ou gestionnaire de son organisation. Sinon 409.
- **La comparaison** (`findingsOf`, `convex/lib/commissioning.ts`). Chaque
  écart `{id, expected, read}` : `sto_bridged` pour une source STO
  `bridged_declared`, `sto_source` pour toute autre source que
  `drive_input` (une machine au STO ponté ou simulé n'est jamais conforme),
  `control:<id>` pour un contrôle de `required_controls` qui n'est pas
  `ok` (`drive_link`, `drive_state`, `estop`, `verdict`, `disk`, `clock`,
  `contract`, `medical`, `bitalino`, `sto_source`, `sto_ready`,
  `drive_limits`, tous rouges en mise en service quand ils ne tiennent pas)
  et pour tout autre contrôle jugé `block` (un autre `warn`, comme la
  température, reste conforme), `control_missing:<id>` pour un contrôle
  requis absent du rapport,
  `drive_unread` ou `drive_tfr`, `drive_hsp`, `drive_lsp`, `drive_acc`,
  `drive_dec` pour une valeur qui diffère d'un dixième ou plus,
  `bitalino_address` (comparée sans casse) et `software_version`, y compris
  quand le registre ne les renseigne pas. `conforming` sans aucun écart.
- **L'enregistrement.** Le texte canonique est signé Ed25519 par la clé du
  catalogue quand elle est posée, puis `machineCommissioning.record` relit la
  référence dans sa transaction : une fiche remplacée ou un opérateur
  désactivé entre les deux refuse l'enregistrement (409), rien d'écrit.
  Sinon une ligne de `machine_commissioning`, une ligne du carnet
  (`commissioning`) et l'audit `commissioning.recorded` (source `machine`,
  sans détail). Le niveau de validation de la machine ne change pas : seule
  une revue du registre l'élève (ANH-147).
- **La réponse.** 200 `{recordId, verdict, findings, signed,
  server_contract_version}`, que la console montre.
- **La lecture.** `listCommissionings` (les 50 dernières d'une machine) et
  `getCommissioning` (une, avec le nom de qui l'a lancée et de qui a attesté,
  le texte signé et sa signature), sous la règle de lecture du registre :
  l'admin Anheart, ou un admin de l'organisation de la machine.
- **Pas de PDF.** Le ticket demandait une fiche PDF dans Convex Storage. La
  fiche est un enregistrement JSON signé : le site la rend en page à
  imprimer, que le navigateur enregistre en PDF, comme le rapport de séance et
  le carnet de bord, et en exporte le texte signé avec sa signature, vérifiable
  hors ligne avec la clé publique du contrat. Aucune bibliothèque PDF, aucun
  fichier dans Storage. Qui vérifie un export vérifie la signature de
  `payload` tel quel, puis, dans le texte signé, que `kind` vaut
  `commissioning_record` et que `machineId` est la machine attendue : la clé
  signe aussi le catalogue, la liste d'opérateurs et la configuration.

### Routes retirées

Les cinq routes de l'ancien mode d'enregistrement ECG (interrogation, début,
fin et statut d'une séance d'enregistrement, envoi des lots ECG) n'existent
plus : leurs chemins répondent **404**, même avec une clé valide. Le client qui
les appelait a été retiré du Pi.

---

## 7. Tâche planifiée

**Lancements en attente (ANH-144).** `sweep-pending-sessions`, **toutes les
minutes** (`training.sweepPendingSessions`) : tout lancement du site encore
`pending` que la revérification à l'armement refuse passe `failed`, avec
`endedAt`, `endReason` et `endCode` : celui qui attend depuis plus de
`PENDING_SESSION_TTL_S` (300 s par défaut, « expired before the machine armed
it »), et celui dont les droits, le pratiquant ou la machine ont changé
pendant qu'il attendait ([Revérification à
l'armement](#revérification-à-larmement-anh-144)). Une machine hors ligne
10 min : son lancement est expiré dans la minute qui suit ses 5 min
d'attente, et la machine revenue ne se le voit pas offrir ; si elle l'avait
lu avant de se taire, la console ne l'aurait armé qu'après confirmation de
son opérateur et réponse 2xx de `training/start`. Sur un 409, elle n'arme
pas et n'envoie pas de fin ; une console antérieure, qui arme avant de
confirmer, s'arrête aussitôt sur la rampe ordinaire. « Expirée » dit donc que le départ n'a pas
été confirmé à temps, pas que la machine n'a pas tourné.

`convex/crons.ts` : `check-offline-machines`, **toutes les minutes**. Une machine
`online` ou `in_session` sans heartbeat depuis **90 s** (`LIVE_FRESH_MS`, le
seuil du site) passe `offline`. Le site n'attend pas ce passage pour
l'afficher hors ligne : il le fait à 90 s, sur `lastHeartbeat` et `serverNow`.
Ce passage écrit l'alerte `machine_offline` de ses gestionnaires et des
admins de son organisation (ANH-90, [§5](#notificationsts-alertes-aux-gestionnaires-anh-90)) ;
une machine déjà `offline` n'en écrit pas d'autre. Il ne lit ni n'écrit
aucune séance, et rend `{checkedCount, markedOfflineCount}`.

`purge-notifications`, **chaque jour** à 3 h 47 UTC : supprime les alertes
inchangées depuis 90 jours (`notifications.purge`).

**Séance sans nouvelles (ANH-216, ANH-231).** `interrupt-silent-sessions`,
**toutes les minutes** (`training.interruptSilentSessions`, appelée avec
`{cursor: null}`), marque `interrupted`, avec `interruptedAt`, toute séance
d'entraînement `active` dont Convex n'a eu **aucune nouvelle depuis 10 min**
(`SESSION_SILENCE_MS`, `lib/training.ts`). Une nouvelle d'une séance,
toujours datée par le serveur, c'est :

- un heartbeat de **sa** machine qui la nomme (`activeSessionId`) : une
  console qui fait tourner la séance la nomme à chaque heartbeat, toutes les
  10 s ;
- la réception de son point de plus grand `t` ou de son événement de plus
  grand rang (une console qui rattrape une séance finie ne la nomme plus,
  mais en envoie les mesures) ;
- sa déclaration par la machine (`_creationTime` d'une séance locale) ou la
  confirmation de son départ (`startedAt` d'un lancement du site).

Ce n'est donc pas le critère de la machine hors ligne : une machine qui
répond mais ne nomme plus la séance (console redémarrée sur un enregistrement
illisible) la voit marquée aussi, et une machine muette 2 min ne fait rien
marquer. Les séances de l'ancien mode (sans `kind`) ne sont pas touchées.
Une passe à la fois. Sa première page écrit un marqueur, une ligne de
`job_runs` (`name: "interrupt"`, le début de la passe comme identité), chaque
page le renouvelle et la dernière le retire ; chacune le lit par son index,
une seule ligne. La tâche ne lance rien tant qu'un marqueur renouvelé il y a
moins de 5 min (`INTERRUPT_RUN_STALE_MS`) tient (`{marked: 0, done: false}`) :
cette passe-là lit toutes les pages. Un marqueur plus ancien (une page qui a
échoué, une page perdue) est repris par la passe suivante, qui repart de la
première page ; une page de la passe reprise, si elle arrive encore, ne lit
rien et ne touche pas au nouveau marqueur.

C'est une tâche à part, bornée. Une transaction lit au plus
`INTERRUPT_BATCH` (50) séances actives, une page de l'index
`by_status_and_organization`, marque celles qui se taisent (`interruptedAt`
lu sur sa propre horloge, jamais sur celle d'une page précédente), et
planifie aussitôt la page suivante avec son curseur (`runAfter(0)`) tant que
la dernière n'est pas lue. Une séance qui se tait coûte les heartbeats de
sa machine sur 10 min qui ne la nomment pas, jusqu'à 120 (un par 5 s au
plus) : 50 séances restent loin des limites d'une transaction Convex. Le
marquage ne tourne pas dans la transaction de `check-offline-machines` : avec
beaucoup de séances orphelines, ces limites atteintes empêcheraient aussi de
passer les machines hors ligne. Ni son coût ni son échec ne retiennent ce
passage. Chaque page rend `{marked, done}` : combien de séances elle a
marquées, et si c'était la dernière. Une page qui échoue arrête la chaîne,
sans autre reprise : la tâche de la minute suivante repart de la première
séance active (`cursor: null`). Les séances déjà marquées ont quitté
l'index, elle ne relit donc que celles qui ont des nouvelles. Seule une page
qui échouerait à chaque passage retiendrait les séances placées après elle :
à l'exploitant de lire alors l'erreur dans les journaux de Convex.

`interrupted` n'est **pas une fin** : la séance peut tourner encore sur une
machine dont le lien est coupé depuis 10 min. Rien n'est demandé à la
machine : `getTrainingStatus` répond `active: true`, `requestStop` pose la
demande d'arrêt qu'elle lira si elle revient, le premier heartbeat qui la
nomme la rend `active`, et la fin qu'elle envoie, même tard, la passe
`completed` ou `failed` avec sa date et sa raison. Ses points et ses
événements sont stockés comme avant (aucune borne de fin : `endedAt` est
absent). Tant que sa machine se tait, elle tient son pratiquant et sa
machine comme une séance active ; une séance auto, seulement jusqu'à sa
borne (ANH-233, [Revérification à l'armement](#revérification-à-larmement-anh-144)),
sans que son statut change.

**Avec les limites de débit (ANH-166).** Un heartbeat, un lot de points ou
d'événements refusé en 429 n'écrit rien, il n'est donc pas une nouvelle.
Une console qui fonctionne comme prévu n'atteint aucune de ces limites : un
heartbeat toutes les 10 s pour une limite d'un par 5 s, et ses lots de
télémétrie et d'événements sous les leurs. Une console qui en envoie trop
voit les requêtes en trop refusées, pas les autres : il en passe toujours
au moins une par 5 s. La déclaration, la confirmation du départ, la fin, la
question de l'arrêt (`getTrainingStatus`) et `requestStop` ne sont pas
limitées, ni la tâche planifiée.

**Clés expirées (ANH-165).** `revoke-expired-machine-keys`, **toutes les
5 minutes** (`machineKeys.revokeExpiredKeys`) : pose `revokedAt` sur les clés
de `machine_api_keys` dont `expiresAt` est passé, 100 au plus par passage.
Ce sont les clés qu'une rotation a remplacées, une fois leur chevauchement
fini, et celles créées avec une expiration. Une telle clé n'ouvre déjà plus
rien depuis son expiration (§6) : la tâche l'écrit, pour que la fiche la
montre révoquée. Une clé sans expiration n'est jamais touchée. Rend
`{revoked}`.

---

## 8. Déployer

Le déploiement de développement existe et reçoit le code par
`npx convex dev --once` ; la production n'a pas encore reçu le nouveau code. Les
environnements, les clés et les commandes réellement utilisées sont dans
[deploiement.md](deploiement.md#3-déployer-convex). Les étapes ci-dessous sont
celles d'un projet **neuf**.

**Enregistrer une version médicale (ANH-139).** La table
`medical_parameters_versions` et son action d'enregistrement ne sont déployées
sur aucun déploiement à ce jour. Après avoir déployé le code qui les contient,
et avant tout lancement distant, inscrire le fichier signé choisi sur ce
déploiement. Depuis la racine du dépôt, la commande ci-dessous construit les
arguments en lisant le fichier et sa signature détachée, puis appelle l'action
interne. Elle doit rendre la version inscrite. Ne pas relancer la même version
ni en inscrire une version égale ou plus ancienne.

```bash
npx convex run medicalParameters:registerVersion "$(node -e 'const fs = require("node:fs"); const content = fs.readFileSync("raspberry-pi/config/medical_parameters.json", "utf8"); const signatureBase64 = fs.readFileSync("raspberry-pi/config/medical_parameters.sig").toString("base64"); process.stdout.write(JSON.stringify({ content, signatureBase64 }));')"
```

Inscrire le fichier signé livré dès le premier déploiement de développement qui
contient cette action, avant de mettre le code en production. Si ce runtime ne
prend pas en charge Ed25519, l'enregistrement échoue fermé ; le repli est une
action avec la directive `"use node"` qui vérifie la signature avec
`node:crypto`.

Inscrire la version aussitôt après le déploiement. Si un lancement laissé en
attente par le code précédent existe encore, l'inscription est refusée ; le
balayage l'échoue dans la minute, puis réessayez. Les lancements déjà expirés
sont échoués à l'inscription avec `expired_before_start`. Si un lancement
atteint l'armement alors qu'aucune version n'est encore inscrite, il échoue
avec `age_refused_before_start`.

1. Installer les dépendances à la racine : `npm ci`.
2. Créer un déploiement de développement et générer `convex/_generated/` :
   ```bash
   npx convex dev
   ```
   La commande demande de se connecter, crée le projet, écrit `CONVEX_DEPLOYMENT`
   et `NEXT_PUBLIC_CONVEX_URL` dans `.env.local`, puis surveille `convex/`.
3. Configurer Clerk : créer un modèle JWT nommé `convex` dans Clerk, puis
   définir `CLERK_JWT_ISSUER_DOMAIN` dans les variables d'environnement **du
   déploiement Convex** (`convex/auth.config.ts` le lit ; `applicationID` vaut
   `convex`). Le jeton envoyé à Convex doit porter les revendications `email`
   et `email_verified` : `users.linkPatientToClerk` y lit l'adresse vérifiée de
   l'appelant, et sans ces deux revendications la liaison est refusée (la
   mutation renvoie `null`).
4. Production :
   ```bash
   npx convex deploy
   ```
5. Créer l'organisation par défaut : lancer une fois la migration
   (`npx convex run migrations/multiOrganization:attachExistingRowsToAnheart '{}'`, voir
   [ci-dessous](#activer-le-multi-organisation)).
6. Configurer Organizations puis le webhook selon la procédure ci-dessous,
   dans son ordre : le webhook après `ANHEART_ORG_ID` et la migration relancée.
   Inviter le premier admin dans l'organisation Clerk Anheart avec `org:admin`,
   dont l'identifiant est `ANHEART_ORG_ID`. Le webhook crée sa fiche et son
   appartenance ; son jeton porte le rôle. Aucun champ de base à éditer.
7. Créer la machine sur le site (admin), copier la clé affichée **une seule
   fois**, et la mettre dans la configuration de la machine
   (`/etc/anheart/anheart.env` sur un Pi installé, `raspberry-pi/.env` sur un
   poste de développement) : `MACHINE_API_KEY=…` et
   `CONVEX_URL=https://<déploiement>.convex.site`.

`npm run dev` lance ensemble Next.js et `convex dev` ; son `predev` exécute
`convex dev --until-success && convex dashboard` (réseau et compte requis).

### Synchronisation par relecture du journal (contrat 1.1)

Ce code ajoute au schéma la table `training_events` (index
`by_session_and_seq` et `by_organization`) et le champ facultatif
`sessions.machineStartedAt`. Rien d'existant ne change de type : un
déploiement qui contient déjà des données l'accepte sans migration. Ce que le
redéploiement doit savoir est dans
[deploiement.md](deploiement.md#36-ce-que-demande-la-synchronisation-par-relecture-du-journal).

### `convex/_generated/api.d.ts` : tenu par un script

Ce fichier est versionné : sans lui, ni les fonctions ni le site ne passent le
contrôle des types. Il liste les modules de `convex/`, un `import` chacun.
`npx convex dev` le réécrit, mais cette commande a besoin d'un déploiement
(depuis la version 1.28 du paquet, écrire `convex/_generated/` passe par le
déploiement) : un fichier ajouté sans elle n'y entrait pas, et le fichier
s'écartait de l'arbre sans que rien le dise.

`scripts/ci/convex-generated-api.mjs` le déduit des fichiers de `convex/`,
sans déploiement et sans réseau, avec la règle du paquet (est un module tout
fichier `.ts` ou `.js` hors de `_generated/`, sauf `schema.ts`, les fichiers
dont le nom a plus d'un point comme `auth.config.ts` ou `*.test.ts`, et les
fichiers sans `import` ni `export`) et dans la forme que le paquet écrit :

```bash
node scripts/ci/convex-generated-api.mjs            # compare, et nomme les modules manquants ou en trop
node scripts/ci/convex-generated-api.mjs --write    # réécrit le fichier
```

Le job `convex-tests` lance la première forme avant le contrôle des types :
une PR qui ajoute, retire ou renomme un module sans réécrire le fichier est
refusée. Après avoir ajouté un fichier à `convex/`, lancer la seconde.

Les composants (ANH-166) : le script lit `convex/convex.config.ts` sous une
seule forme, `import <nom> from "<paquet>/convex.config.js";` puis
`app.use(<nom>, { name: "<composant>" });`, le nom écrit en clair, et écrit
pour chacun la ligne que la commande Convex écrit
(`<composant>: import("<paquet>/_generated/component.js").ComponentApi<"<composant>">;`).
La sortie a été comparée à celle de `npx convex codegen` pour le limiteur de
débit : identique. Un `use` sans nom (la commande prendrait celui du paquet,
qui n'est pas dans l'arbre), un composant défini dans l'arbre (un
`convex.config.ts` dans un dossier sous `convex/`, ou importé par un chemin
relatif) ou deux composants du même nom sont refusés.

Limites : le script ne juge que `api.d.ts`, pas les quatre autres fichiers de
`convex/_generated/`, qui ne dépendent ni de la liste des modules ni des
composants montés. Si une version ultérieure du paquet écrit ce fichier
autrement, le script doit suivre dans la même PR.

### Composant de limitation de débit (ANH-166)

Le premier `npx convex deploy` (ou `npx convex dev`) de ce code installe le
composant `rateLimiter` et sa table ; rien n'est à lancer à la main, et aucune
donnée existante n'est touchée. Ses lignes, une par limite et par machine ou
compte, ne sont jamais purgées : leur nombre est borné par le nombre de
machines et de comptes. Cela n'a été vérifié contre aucun déploiement.

### Envoi d'e-mails (ANH-90, ANH-237)

Le composant `resend` n'est plus monté. L'action interne
`notificationEmails.send` appelle `POST https://api.resend.com/emails` avec
`fetch`. **Rien n'est envoyé ni mis en attente** tant que le déploiement
n'a pas ses trois variables valides, inchangées :

| Variable | Contenu |
|---|---|
| `RESEND_API_KEY` | Clé d'API du compte Resend du responsable produit. Secret. |
| `NOTIFICATION_EMAIL_FROM` | Expéditeur, d'un domaine vérifié dans ce compte, par exemple `Gaura <alertes@exemple.fr>`. |
| `SITE_URL` | Adresse du site en `https://`, sans rien après le chemin : le lien de l'e-mail y ajoute `/{langue}/dashboard/notifications`. |

```bash
npx convex env set RESEND_API_KEY re_…
npx convex env set NOTIFICATION_EMAIL_FROM "Gaura <alertes@exemple.fr>"
npx convex env set SITE_URL https://…
```

Sans l'une des trois, aucune alerte n'est mise en file d'envoi et la page
des alertes du site le dit (`getSettings().emailAvailable`). La clé est lue
dans l'environnement au moment de l'envoi : elle n'est jamais écrite dans
une table, dans les arguments planifiés, dans un retour de fonction ou dans
un journal. Retirer une variable arrête aussi les envois déjà planifiés.

Chaque envoi relit l'alerte et son destinataire juste avant l'appel : aucune
requête pour une alerte disparue ou déjà `sent`/`failed`, un compte supprimé
ou marqué `clerkDeletedAt`, ou une adresse vide. L'organisation doit encore
exister et ne pas être supprimée ; la machine doit encore exister, ne pas
être supprimée et appartenir à cette organisation. Le compte doit y être
admin actif, ou gestionnaire actif avec un lien vers cette machine dans la
même organisation, selon la règle partagée avec `recipientsOf`. Sinon,
l'e-mail finit `failed` avec `email_recipient_gone`, sans appel REST.
Le contenu vient uniquement de `alertEmail`, dans la langue du destinataire.

L'en-tête `Idempotency-Key` vaut `notification:<identifiant de l'alerte>`.
[Resend conserve ces clés 24 heures](https://resend.com/changelog/idempotency-keys).
Les constantes exportées de `notificationEmails.ts` bornent les reprises :
`EMAIL_MAX_ATTEMPTS` = 5, `EMAIL_RETRY_DELAYS_MS` = 1 min, 5 min, 30 min,
2 h, et `EMAIL_RETRY_WINDOW_MS` = 23 h depuis la mise en attente. Chaque
délai est raccourci au hasard de 20 % au plus (`EMAIL_RETRY_JITTER`), pour
que les reprises de plusieurs alertes ne tombent pas ensemble. Un en-tête
`Retry-After` de la réponse (secondes ou date HTTP, `retryAfterMs`) allonge
le délai s'il demande plus, jamais au-delà du plus long délai (2 h), sur
lequel compte la clôture des e-mails abandonnés. Aucune des
cinq tentatives au plus ne commence après cette fenêtre ; chaque requête a
un délai maximal de 30 s (`EMAIL_REQUEST_TIMEOUT_MS`) si le runtime fournit
`AbortSignal.timeout` ou `AbortController` avec `setTimeout`, sinon elle part
sans signal ni délai propre, ces fonctionnalités n'ayant pas été vérifiées
sur le déploiement. Les réponses 429, 5xx, les erreurs réseau et les 409 dont
le champ JSON `name` vaut `concurrent_idempotent_requests` sont repris.
Une 409 `invalid_idempotent_request` finit avec `email_idempotency_conflict` :
l'e-mail a peut-être déjà été envoyé. Les autres 409, corps illisible compris,
finissent avec `email_http_409`. Seul le champ `name` est examiné, sans
conserver ni journaliser le corps. Les autres réponses, dont les autres 4xx,
échouent immédiatement. L'état
`email` de l'alerte garde le nombre de tentatives, les dates, un code d'échec
final ou l'identifiant Resend après succès. `notifications.purge` le supprime
avec l'alerte après 90 jours sans changement de l'alerte, et `users.deleteUser`
le retire avec les alertes des organisations retirées pour ce compte.

Une action planifiée s'exécute au plus une fois (documentation du paquet
Convex 1.46.0 installé, `src/server/scheduler.ts`, lignes 39-40) : si elle ne
tourne jamais ou s'arrête hors des blocs qui enregistrent son résultat lors
d'une panne d'infrastructure, seul le premier passage de la purge quotidienne
existante planifie `notificationEmails.abandonPending` ; ses suites
(`continuation: true`) ne la replanifient pas. Cette mutation passe en `failed`
avec `email_abandoned` les e-mails `pending` sans changement depuis plus de
`EMAIL_ABANDONED_AFTER_MS` (3 h : le plus long délai de reprise, 2 h, plus
1 h de marge). Elle traite 500 lignes au plus par transaction, par l'index
`by_email_status_and_updated`, et planifie la suite si le lot est plein.
La trace `email_abandoned` est donc écrite au plus tard au passage quotidien
qui suit la marge. Seul `email.updatedAt` change : la rétention de l'alerte
reste fondée sur son propre `updatedAt`.

Pour ANH-82 : le composant `resend` n'est plus monté et ses tables n'ont
jamais reçu d'e-mail, aucune clé n'ayant été posée. Leur retrait est une
étape d'après le déploiement ([deploiement.md](deploiement.md#33-vers-la-production),
ligne « Après la pipeline »), non vérifiée contre un déploiement.

Le webhook de Resend (statuts de remise) n'est pas branché :
le site ne dit pas si un e-mail est arrivé. Aucun compte, aucune clé et aucun
domaine n'existent à ce jour ; rien de cela n'a été vérifié contre un
déploiement ni contre Resend.

### Migration du retrait de l'ancien mode ECG

**Exécutée sur le développement et sur la production les 28 et
29 octobre 2026** (ANH-82). Une mutation interne de
`convex/migrations/retireLegacyRecording.ts`, à lancer à la main, une fois par
déploiement, **après** avoir déployé ce code :

```bash
npx convex run migrations/retireLegacyRecording:failOpenRecordingSessions
```

**Telle qu'écrite, cette ligne vise le déploiement de développement.**
Ce qui le décide est la clé `CONVEX_DEPLOY_KEY` de `.env.local`, celle du
développement
([deploiement.md, section 2](deploiement.md#2-les-clés-et-où-elles-sont-rangées)) :
la CLI charge ce fichier, et une clé de déploiement présente dans
l'environnement désigne à elle seule le déploiement visé. Deux conséquences,
lues dans le paquet installé (convex 1.46.0,
`src/cli/lib/deploymentSelection.ts`) :

- `CONVEX_DEPLOYMENT` n'est pas consulté tant qu'une clé est là ;
- **l'option `--prod` est ignorée.** Dans ce dépôt,
  `npx convex run --prod …` agit sur le développement, sans le dire. Ne pas
  s'en servir pour viser la production.

Pour la production, c'est sa clé qu'il faut passer, **après** le
`convex deploy` de la production
([deploiement.md, section 3.3](deploiement.md#33-vers-la-production)), en
deux temps.

1. **Lire quel déploiement la clé désigne, avant de lancer quoi que ce
   soit.** Une clé de déploiement commence par le type et le nom de son
   déploiement, jusqu'au `|` qui précède sa partie secrète :

   ```bash
   sed -n 's/^CONVEX_DEPLOY_KEY_PROD=\([a-z]*:[a-z0-9-]*\)|.*/\1/p' .env.local
   ```

   La ligne affichée doit être `prod:clean-giraffe-153`, le déploiement de
   production ([deploiement.md, section 1](deploiement.md#1-les-environnements)).
   Si elle commence par `dev:`, porte un autre nom, ou si rien ne s'affiche,
   ne pas continuer. Cette lecture ne passe pas par la CLI et ne contacte
   aucun déploiement : elle ne dépend donc pas de ce que la CLI choisirait,
   et elle n'affiche pas la partie secrète de la clé.
2. **Lancer la mutation avec cette clé** :

   ```bash
   CONVEX_DEPLOY_KEY="$(grep '^CONVEX_DEPLOY_KEY_PROD=' .env.local | cut -d= -f2-)" \
     npx convex run migrations/retireLegacyRecording:failOpenRecordingSessions
   ```

   Une variable déjà présente dans l'environnement l'emporte sur celle de
   `.env.local`, que la CLI ne charge que pour les variables absentes : la
   clé passée sur la ligne remplace donc celle du développement, pour cette
   commande seulement.

| Mutation | Effet | Résultat renvoyé |
|---|---|---|
| `failOpenRecordingSessions` | Passe `failed` toute séance de l'ancien mode (sans `kind`) encore `pending` ou `active`, avec `endReason = "legacy mode retired"` et `endedAt`. Les séances d'enregistrement finies et toutes les séances d'entraînement ne sont pas touchées ; les lignes gardent leur forme (pas de `kind` ajouté). Le statut de la machine n'est pas écrit : le prochain heartbeat le recalcule. | `{machinesChecked, sessionsFailed}` |

Elle est idempotente : une seconde exécution renvoie zéro. Pourquoi elle
compte : une séance d'enregistrement restée `pending` refuse tout lancement
auto sur sa machine (« A session is already waiting for this machine ») et
empêche de supprimer cette machine.

**Les compteurs à vérifier**, sur chaque déploiement, en gardant la sortie des
deux exécutions :

| Compteur | Ce qu'il doit valoir |
|---|---|
| `machinesChecked`, dans les deux résultats | le nombre de documents de la table `machines` du déploiement visé, machines supprimées comprises : la migration a lu toutes ses machines. Le compter à part, avec la commande donnée sous ce tableau. |
| `sessionsFailed`, première exécution | le nombre de séances de l'ancien mode restées `pending` ou `active`. À noter : rien ne permet de le retrouver ensuite. |
| `sessionsFailed`, **seconde exécution** | `0`. Relancer la mutation une fois : ce zéro est la preuve que la première a tout traité. |

Pour compter les machines d'un déploiement, précéder la commande de la même
variable `CONVEX_DEPLOY_KEY` qu'à l'étape 2 pour la production :

```bash
npx convex data machines --format jsonLines --limit 10000 | wc -l
```

`npx convex data machines` seul n'affiche que les 100 documents les plus
récents : il ne compte pas au-delà. Avec `--format jsonLines` chaque document
tient sur une ligne, et `--limit` repousse la borne. Si le nombre obtenu est
égal à la limite donnée, la relever et recommencer.

La seconde mutation de ce retrait, `removeMachineConfig`, a vidé
`machines.config` sur les deux déploiements ; le champ a ensuite quitté
`convex/schema.ts`, avec la mutation et ses tests (ANH-211). Avant de pousser
ce schéma sur un déploiement, le contrôle en lecture seule de
[deploiement.md, section 3.7](deploiement.md#37-contrôler-les-champs-retirés-des-machines)
vérifie qu'aucune machine ne porte plus le champ : sinon Convex refuserait le
schéma. La valeur `recording` de `sessions.kind`, elle, a pu partir tout de
suite : aucun code ne l'a jamais écrite.

`convex/legacyRecordingRetired.test.ts` exerce cette mutation en mémoire, et
le refus par le schéma d'une machine qui porterait encore `config`
(`npm run test:convex`). Ce n'est pas une preuve sur des données réelles.

### Migration des clés machine (ANH-165)

**Exécutée sur le développement et sur la production les 28 et
29 octobre 2026** (ANH-82), puis retirée (ANH-238). L'action
`migrations/machineApiKeys:moveMachineKeysToTable` déplaçait la clé unique de
chaque machine (`machines.apiKey`, `machines.apiKeySelector`) dans
`machine_api_keys`, sans expiration ni auteur, puis vidait ces deux champs ;
une valeur réversible d'avant ANH-121 était effacée sans être déplacée
(`legacyDiscarded`), et un sélecteur déjà tenu par une autre machine restait en
place, compté dans `selectorConflicts`. Elle a quitté le code avec les deux
champs, leurs index et le repli de `convex/lib/machineAuth.ts` : une machine ne
s'authentifie plus que par une ligne de la table (§6).

Avant de pousser ce schéma sur un déploiement, le contrôle en lecture seule de
[deploiement.md, section 3.7](deploiement.md#37-contrôler-les-champs-retirés-des-machines)
vérifie qu'aucune machine ne porte plus `apiKey` ni `apiKeySelector`, et dit
quoi faire sinon. `convex/machineAuth.test.ts` vérifie que le schéma refuse
ces champs et qu'une clé absente, inconnue, sortie de la table, révoquée ou
expirée reçoit 401 sur les 14 routes, quand une clé valide les ouvre.

### Rotation d'une clé machine (ANH-165)

La procédure (nouvelle clé avec chevauchement, installation sur le Pi,
révocation, clé compromise, commandes `createKeyByOperator` et
`revokeKeyByOperator` sans tableau de bord) et le résultat de son essai sur le
déploiement de développement sont dans
[secrets.md, 3.1](secrets.md#31-clé-de-la-machine).

### Activer le multi-organisation

Ces étapes sont **manuelles** et reviennent au responsable produit : aucune
n'est faite par le code ni par l'intégration continue. Elles n'ont été
exécutées sur aucun déploiement ; la migration n'a tourné qu'en mémoire, dans
les tests (`convex/multiOrganizationMigration.test.ts`).

**A. Sur chaque déploiement existant, juste après avoir déployé ce code**

1. Lancer la migration :
   ```bash
   npx convex run migrations/multiOrganization:attachExistingRowsToAnheart '{}'
   ```
   Elle crée l'organisation « Anheart », y rattache toutes les lignes sans
   organisation des neuf tables, et crée pour chaque compte une appartenance
   active avec son rôle actuel. Elle travaille par lots (500 lignes par
   défaut, argument `batchSize`, 1000 au plus) et se replanifie seule jusqu'à
   ce qu'il ne reste rien : la réponse `done: false` veut dire que la suite est
   planifiée. Elle ne touche jamais une ligne qui a déjà une organisation ; la
   relancer ne change rien. C'est une mutation **interne** : le site ne peut
   pas l'appeler.
2. Vérifier dans le tableau de bord Convex : une ligne dans `organizations`,
   une ligne `memberships` par compte, plus aucune machine ni séance sans
   `organizationId`.

Entre le déploiement et la fin de la migration, tout appel du tableau de bord
qui dépend d'une organisation est refusé pour tout le monde (code
`no_organization`, « Votre compte n'appartient à aucune organisation »), **y compris une demande d'arrêt à
distance** ; la liste des pratiquants servie à la machine est vide ; une séance
démarrée à la console est enregistrée sans son pratiquant, qui n'est pas
rétabli ensuite. **Déployer quand aucune séance n'est en cours et lancer la
migration aussitôt** (détail dans
[deploiement.md](deploiement.md#31-vers-le-développement)). Tant que
`ANHEART_ORG_ID` n'est pas définie, le site fonctionne ensuite comme avant, en
mono-organisation.

**B. Dans Clerk (tableau de bord Clerk, instance du déploiement)**

1. Activer **Organizations**.
2. Créer trois rôles personnalisés, avec exactement ces clés : `org:admin`
   (existe par défaut), `org:gestionnaire`, `org:patient`. Créer les
   permissions `org:sessions:launch`, `org:patients:manage`,
   `org:machines:manage`, `org:programmes:read` et les attribuer aux rôles.
   Convex décide aujourd'hui sur l'organisation et le **rôle** ; il ne lit pas
   encore les permissions. Choisir `org:patient` comme rôle par défaut des
   nouveaux membres : Convex refuse tout autre rôle que ces trois-là, donc le
   rôle `org:member` que Clerk propose par défaut ne donne accès à rien.
   Ne donner les permissions **système** des membres (`org:sys_memberships:read`,
   `org:sys_memberships:manage`) qu'à `org:admin` : le panneau « Gérer » du
   sélecteur d'organisation du site les applique, et un gestionnaire ou un
   patient qui les aurait verrait le nom et l'adresse de tous les membres.
   Désactiver la création d'organisations par les utilisateurs : sinon
   n'importe quel compte crée la sienne et en devient `org_admin`.
3. Créer l'organisation « Anheart » et noter son identifiant (`org_…`). N'y
   ajouter personne, pas même un propriétaire choisi à la création, avant que
   le webhook soit configuré (C, étape 3) : Clerk ne rejoue pas pour un
   nouvel endpoint les événements produits avant lui, et Convex ne connaîtrait
   pas ces appartenances.
4. Dans le modèle JWT nommé `convex`, ajouter aux revendications existantes
   (`email`, `email_verified`…) :
   ```json
   {
     "org_id": "{{org.id}}",
     "org_role": "{{org.role}}",
     "org_permissions": "{{org_membership.permissions}}"
   }
   ```
   `org_id` et `org_role` sont obligatoires. Le nom exact du raccourci des
   permissions est à vérifier dans l'éditeur de modèles de Clerk ; s'il
   n'existe pas, omettre la ligne `org_permissions`, que Convex ne lit pas.
   Quand l'utilisateur n'a pas d'organisation active, Clerk met `org_id` à
   `null` : Convex le traite comme « pas d'organisation active ».

**C. Dans Convex (le site sait choisir une organisation depuis ANH-187)**

**Avant de configurer le webhook décrit plus bas.** Un webhook actif avant
`ANHEART_ORG_ID` reçoit l'organisation Anheart de Clerk comme une organisation
quelconque et lui crée sa propre ligne, distincte de l'organisation par
défaut qui porte les données existantes (avec ses membres si on en a ajouté
dans Clerk). La migration de l'étape 2 s'arrête alors sans rien écrire (« Two Anheart organisations… ») au lieu de
relier la mauvaise ligne : les machines, séances et comptes existants restent
dans l'organisation par défaut. Pour en sortir :
[« Sortir de deux organisations Anheart »](#sortir-de-deux-organisations-anheart).
Ordre complet, côté site compris :
[tableau-de-bord.md, « Amorçage d'un déploiement »](tableau-de-bord.md#amorçage-dun-déploiement).

1. Définir la variable d'environnement du déploiement :
   ```bash
   npx convex env set ANHEART_ORG_ID org_…
   ```
   À partir de là, tout jeton sans organisation est refusé (le site affiche
   « Choisissez une organisation pour continuer. »), et seuls les
   `org:admin` de cette organisation sont admins Anheart.
2. Relancer la migration (même commande qu'en A) : elle relie l'organisation
   par défaut à cette organisation Clerk (`clerkOrgId`) au lieu d'en créer une
   autre. Sans cela, les jetons de l'organisation Anheart sont refusés (code
   `organization_not_synchronized`, « Cette organisation n'est pas encore
   connue du serveur »). Vérifier qu'**une seule**
   organisation porte ce `clerkOrgId` (c'est lui qui compte : le slug peut
   devenir celui de Clerk, par exemple après une réparation) et qu'aucune n'a
   le slug `anheart` sans `clerkOrgId`.
3. Configurer le webhook ([ci-dessous](#webhook-clerk-vers-le-miroir)), puis
   seulement inviter le premier admin dans l'organisation Anheart depuis
   Clerk, avec le rôle `org:admin`, et faire entrer chaque compte existant
   dans son organisation Clerk avec son rôle. Jusque-là, un compte existant
   n'a plus accès à rien : enchaîner les étapes 1 à 3 dans une même fenêtre
   annoncée.

Ne définir `ANHEART_ORG_ID` qu'une fois en ligne la version du site qui porte
le sélecteur d'organisation (ANH-187) : sans organisation active dans sa
session Clerk, un utilisateur n'a plus accès à rien, et le site le lui dit en
lui proposant d'en choisir une. Procédure d'amorçage pas à pas, côté site :
[tableau-de-bord.md §2](tableau-de-bord.md#amorçage-dun-déploiement).

Les organisations clientes arrivent par le webhook décrit ci-dessous ; ni la
migration ni la première connexion ne les créent à partir d'un jeton. Tant que
l'événement n'a pas été reçu, une organisation inconnue reste refusée.

#### Sortir de deux organisations Anheart

Si le webhook a reçu l'organisation Anheart de Clerk avant que
`ANHEART_ORG_ID` soit définie, il lui a créé sa propre ligne, et la migration
s'arrête (« Two Anheart organisations… »). La réparation se fait en deux
temps, `ANHEART_ORG_ID` étant posée. C'est une mutation **interne** (le site
ne peut pas l'appeler).

**1. Décrire, sans rien écrire** :

```bash
npx convex run migrations/multiOrganization:repairDuplicatedAnheartOrganization '{}'
```

La réponse `status: "dry_run"` dit ce que la réparation ferait :

- `absorbs` : la ligne qui serait absorbée, celle dont `clerkOrgId` vaut
  `ANHEART_ORG_ID` (`name`, `slug`, `clerkOrgId`, nombre d'appartenances
  `memberships` et d'admins actifs `admins`) ;
- `links` : l'organisation par défaut qui serait reliée à Clerk (`name`,
  `slug`, en principe « Anheart » et `anheart`) ;
- `movedMemberships`, `mergedMemberships`, `movedUsers` : les nombres
  d'appartenances déplacées ou fusionnées et de comptes déplacés.

**Avant d'appliquer, vérifier dans le tableau de bord Clerk que `absorbs`
est bien l'organisation Anheart** : même nom, même slug, même identifiant,
et des admins qui sont ceux d'Anheart. Rien dans la base ne distingue
l'organisation Anheart d'une organisation cliente : si `ANHEART_ORG_ID`
désigne par erreur une cliente déjà reçue par le webhook, la migration
s'arrête de la même façon, et appliquer la réparation absorberait ce client,
dont l'identifiant Clerk désignerait ensuite toutes les données d'avant la
migration, données de santé comprises. Dans ce cas, ne pas appliquer :
corriger `ANHEART_ORG_ID` (`npx convex env set ANHEART_ORG_ID org_…`) et
relancer la description.

**2. Appliquer**, en recopiant exactement le nom que la description a donné
dans `absorbs.name` :

```bash
npx convex run migrations/multiOrganization:repairDuplicatedAnheartOrganization '{"apply": true, "expectedName": "<absorbs.name>"}'
```

Le nom est écrit en JSON, entre guillemets, dans une chaîne que le shell lit
entre apostrophes : une apostrophe du nom s'y écrit `'\''` (« L'Atelier »
devient `"expectedName": "L'\''Atelier"`), un guillemet `\"` et une barre
oblique inverse `\\`.

Sans `expectedName`, ou avec un autre nom, elle refuse sans rien écrire.
Sinon, en une seule transaction :

- chaque appartenance de cette ligne passe à l'organisation par défaut. Un
  compte qui y avait déjà la sienne (la migration en a donné une à chaque
  compte existant) n'en garde qu'une, qui prend le rôle, l'état et les
  identifiants envoyés par Clerk : à partir de `ANHEART_ORG_ID`, c'est Clerk
  qui fait foi sur les rôles ;
- un compte que le webhook a créé dans cette ligne prend l'organisation par
  défaut pour organisation principale ;
- la ligne est supprimée et l'organisation par défaut est reliée à
  l'organisation Clerk (`clerkOrgId`), avec le nom, le slug et les dates que
  le webhook avait reçus. Son slug devient donc celui de Clerk, qui peut ne
  pas être `anheart`.

Elle répond `status: "repaired"`, avec l'`organizationId` de l'organisation
par défaut et les mêmes trois nombres. Relancer ensuite la migration (même
commande qu'en A) : elle doit répondre avec le même `organizationId`.
Vérifier dans le tableau de bord Convex qu'une seule organisation porte ce
`clerkOrgId` et qu'aucune n'a le slug `anheart` sans `clerkOrgId`. Les
webhooks suivants écrivent dans l'organisation par défaut ; une livraison
plus ancienne que ce qu'elle a repris ne change rien.

La description comme l'application refusent, sans rien écrire :

- si `ANHEART_ORG_ID` n'est pas définie ;
- si Clerk a supprimé l'organisation que nomme `ANHEART_ORG_ID` : vérifier la
  variable ;
- si la ligne du webhook porte d'autres données : machine, séance, télémétrie
  ou événement de séance, programme, droit de lancement, lien entre un
  gestionnaire et une machine ou un patient, invitation de patient. Le message
  nomme la table. Quelqu'un a alors travaillé dans cette organisation, et
  rattacher ou supprimer ces lignes demande de les examiner une à une : aucune
  procédure n'est écrite pour ce cas, qui revient au responsable produit ;
- si un même compte a deux appartenances dans la ligne du webhook, ou si un
  membre de cette ligne en a deux dans l'organisation par défaut (Clerk n'en
  donne qu'une par organisation) : la réparation ne sait pas laquelle garder
  ni dans laquelle fusionner. N'en garder qu'une, à la main, puis relancer la
  description.

Relancée après une réparation, ou quand l'ordre de l'amorçage a été suivi,
elle répond `status: "nothing_to_repair"` et ne change rien. Comme la
migration, elle n'a tourné qu'en mémoire, dans les tests
(`convex/multiOrganizationMigration.test.ts`), sur aucun déploiement.

### Webhook Clerk vers le miroir

`POST /clerk/webhook` reçoit `organization.created`, `organization.updated`,
`organization.deleted`, `organizationMembership.created|updated|deleted`
et `user.deleted`.
La route vérifie la signature Svix HMAC-SHA256 sur le corps brut avec WebCrypto,
avant de décoder le JSON. Les trois en-têtes `svix-id`, `svix-timestamp` et
`svix-signature` sont requis ; l'horodatage de livraison doit être à moins de
cinq minutes de l'horloge du serveur. Le corps est limité à 1 Mio.

Un événement déjà traité (`clerk_webhook_events`, index `by_event_id`) est
acquitté sans nouvelle écriture. Les dates de modification et d'événement
empêchent une livraison ancienne d'écraser un état plus récent. Une organisation
supprimée garde une trace de suppression et ses membres deviennent inactifs ;
une livraison tardive ne la recrée pas. Une nouvelle invitation peut réactiver
une appartenance avec un nouvel identifiant Clerk. Un événement d'appartenance
peut créer l'organisation et le compte manquants ; il ne remplace pas les champs
communs d'un compte existant. L'organisation Anheart par défaut est reliée quand
l'identifiant reçu correspond à `ANHEART_ORG_ID`.

**À configurer par le responsable du déploiement**, une fois `ANHEART_ORG_ID`
posée et la migration relancée (C ci-dessus) : créer un endpoint Clerk
vers l'URL `.convex.site/clerk/webhook` de l'environnement choisi, activer
les sept événements ci-dessus et poser son secret dans
`CLERK_WEBHOOK_SIGNING_SECRET` sur le même déploiement Convex. Ne pas utiliser
le secret de production pour la recette. Envoyer ensuite un événement signé
de test et vérifier les lignes du miroir, puis rejouer la livraison : une seule
ligne d'événement doit subsister. Sans secret, la route répond 503 ; signature
refusée, 401 ; charge illisible, 400 ; événement accepté ou ignoré, 204.
N'ajouter de membre à l'organisation Anheart dans Clerk qu'une fois l'endpoint
créé : Clerk ne lui envoie pas les événements produits avant lui (B, étape 3).

**Délai des droits portés par un jeton** : le rôle du jeton Clerk vérifié reste
l'autorité de l'appelant jusqu'à son expiration. La réception d'un retrait dans
le miroir ne révoque pas à elle seule un jeton déjà émis. Le retrait est immédiat
pour le roster et les nouveaux liens de séance, qui lisent les appartenances
actives ; une appartenance révoquée n'est pas réactivée par une reconnexion avec
un ancien jeton. Une organisation supprimée est refusée dès réception.

Poser également `CLERK_SECRET_KEY` dans les variables Convex, pour l'envoi des
invitations et la vérification des adresses par l'API Clerk. Cette clé appartient
à la même instance que le webhook et l'émetteur JWT. Sans réponse vérifiable,
une création ou mise à jour de membre répond 503 et attend une nouvelle livraison.
Les retraits ne dépendent pas de cet appel externe.

Pour une recette, utiliser l'instance Clerk de développement et une adresse
`qa-…+clerk_test@example.com` : inviter depuis Patients, accepter l'invitation,
ouvrir « Mes machines » et vérifier que l'identifiant Convex est celui de la
fiche pré-créée. Rejouer la livraison pour vérifier l'absence de doublon.
Configurer aussi l'URL d'accueil et les redirections du portail Clerk pour
l'environnement du site. Sans cette configuration, le portail de développement
confirme l'acceptation mais affiche « Start building » ; le patient doit alors
revenir sur le site et s'y connecter pour ouvrir « Mes machines ».

`createPatient` passe de mutation à action : déployer Convex et le site pendant
la même fenêtre ANH-82, puis recharger les anciens onglets. Un ancien site ne
peut pas appeler cette action comme une mutation. Contrôler les éventuelles
anciennes fiches en conflit avant cette opération ; ne pas les fusionner sur
la seule égalité d'adresse.

Références du protocole : [vérification Svix](https://docs.svix.com/receiving/verifying-payloads/how-manual)
et [ordre des événements Clerk](https://clerk.com/docs/guides/development/webhooks/overview).

---

## 9. Défauts connus et reste à faire

### Migration des credentials avec ANH-82 : opération à réaliser

Le correctif logiciel refuse les credentials historiques dès son déploiement.
Il ne transforme pas les clés existantes et ne les accepte jamais en secours.
Les nouvelles colonnes sont optionnelles pour permettre le chargement des
anciens documents ; cela ne leur accorde aucun droit d'authentification.

1. Le responsable ANH-82 valide une fenêtre d'interruption et les machines à
   reprovisionner. Préparer un environnement de recette synthétique et une
   version de repli conservant le nouveau vérificateur. Ne pas exporter les
   anciennes clés, ni les placer dans des tickets, logs, captures ou rapports.
2. Valider le schéma additif et l'index avant la bascule. Sur une grande table,
   préparer d'abord l'index avec `staged: true`, attendre son remplissage puis
   l'activer avant de déployer les queries qui l'utilisent. Le correctif livré
   utilise un index actif ; cette étape préparatoire dépend du volume réel.
3. Après confirmation humaine de l'opération de production, déployer le
   correctif et créer une nouvelle clé pour chaque machine dont la valeur est
   historique (fiche de la machine, carte **Clés de la machine**, **Nouvelle
   clé**), avec un compte d'admin (ANH-165).
   Transmettre le résultat unique au responsable de la machine par le canal de
   provisionnement approuvé, puis mettre à jour sa configuration locale. En cas
   de perte du résultat, créer une autre clé ; aucune récupération n'est possible.
4. Vérifier un heartbeat avec la nouvelle clé et **401** avec l'ancienne.
   Traiter aussi les machines supprimées/désactivées : leur valeur historique
   doit disparaître sans les réactiver ni distribuer leur credential. La
   migration `moveMachineKeysToTable`
   ([§8](#migration-des-clés-machine-anh-165)) l'a fait sur les deux
   déploiements en octobre 2026 : valeurs réversibles effacées sans export,
   vérificateurs déplacés dans la table. Les anciens champs ont quitté le
   schéma depuis (ANH-238).
5. En cas d'échec, laisser la synchronisation interrompue ou revenir uniquement
   à une version qui conserve ce schéma et ce vérificateur. Ne jamais restaurer
   la base64 réversible, les anciennes clés ou l'ancien code d'authentification.
   Reprendre le provisionnement, créer une nouvelle clé si nécessaire. Les sauvegardes
   historiques restent sensibles et suivent la politique de rétention du
   responsable ; le correctif ne prétend pas les purger.

Les suites `convex/machineAuth.test.ts` et `convex/machineCredential.test.ts`
exercent ces comportements sur fixtures synthétiques avec les fonctions et
routes enregistrées (`npm run test:convex`). Elles ne prouvent ni une migration
réelle ni un déploiement. ANH-121 reste incomplet jusqu'à l'opération ANH-82.

### Constats historiques et suivi

Constats initiaux relevés à la lecture ; les lignes 1 et 2 ont désormais des
régressions locales exécutables.

| # | Constat | Conséquence |
|---|---|---|
| 1 | **Correctif logiciel ANH-121 : digest HMAC-SHA-256 salé.** | Les anciennes valeurs doivent encore être remplacées par de nouvelles clés lors de l'opération ANH-82 ; aucune migration réelle n'est attestée ici. |
| 2 | **Correctif logiciel ANH-121 : suppression/désactivation refusée.** | Les routes renvoient 401 ; le déploiement reste à effectuer avec ANH-82. |
| 3 | ~~`users.getCurrentUser` : validateur de retour incomplet.~~ **Corrigé.** Le validateur déclare `hrMax` et `birthYear`. | Vérifié sur le déploiement de développement le 1er octobre 2026 : la query répond après réglage de la FC max du compte. |
| 4 | ~~Séances locales sans pratiquant.~~ **Corrigé dans le logiciel par ANH-84.** La console envoie `userId` (et `subjectLabel` tant qu'elle a le nom en mémoire) pour une séance lancée à la machine avec un passager ; une séance de banc n'en porte pas, avec `occupancy = bench`. | Une séance lancée à la machine apparaît au nom du passager choisi, s'il a toujours le droit à sa déclaration (ANH-180). Non vérifié sur un déploiement : effet en production avec le redéploiement ANH-82. |
| 5 | ~~`/api/machine/roster` inutilisé.~~ **Corrigé dans le logiciel par ANH-84.** | La console demande la liste à son démarrage puis toutes les 60 s au repos ; elle y prend le passager, sa FC max et son année de naissance. |
| 6 | **Libellés d'actions de sécurité.** Le Pi envoie `freeze`, `quick_stop`, `go_silent` ; les traductions du site connaissent `hold`, `stop`, `estop`. Le commentaire du schéma cite aussi `"hold"`. | Ces trois actions s'affichent en valeur brute. |
| 7 | **Pas d'ECG pour les séances d'entraînement.** La console locale n'envoie que la télémétrie à 1 Hz. | Pas de tracé ECG pour une séance auto/manuelle. Son résumé et son rapport existent depuis ANH-89, calculés sur la télémétrie puis sur l'enregistrement déposé, sans ECG. |
| 8 | **Logiciel d'invitation et d'amorçage ANH-157.** | Action Clerk, liaison par webhook à adresse vérifiée et premier admin `org:admin`. La configuration et la recette de l'environnement sont requises avant mise en production (§8). |
| 9 | **Corrigé par ANH-148 : historique borné.** | Heartbeats conservés 24 h, santé agrégée par 5 min conservée 90 jours. Purge quotidienne et par machine active, sans purge de télémétrie. |
| 10 | **Tests automatisés Convex présents**, dont authentification machine et confidentialité des séances ; déploiement ANH-82 encore requis. | `npm run test:convex` rejoue les scénarios synthétiques ; ce n'est pas une preuve de production. |
| 11 | **Séance orpheline.** Si la console s'arrête pendant une séance (arrêt du conteneur, coupure), elle n'envoie pas `/training/end` à ce moment-là. Trouvé à l'essai du 1er octobre 2026. Une console qui synchronise par relecture du journal envoie cette fin à son démarrage suivant, en relisant l'enregistrement ([raspberry-pi.md, 8.4](raspberry-pi.md#84-après-un-redémarrage-de-la-console)). | Jusqu'à ce démarrage, la séance reste `active` dans Convex, au plus 10 min sans nouvelles : elle passe alors `interrupted` (« interrompue, fin inconnue », [Tâche planifiée](#7-tâche-planifiée), ANH-216), et le reste si la console ne redémarre pas, ou si l'enregistrement est introuvable ou ne se lit pas ([raspberry-pi.md, 8.7](raspberry-pi.md#87-limites)). Aucune fonction Convex ne termine une séance active sans la fin envoyée par la console. La machine repasse `online` au redémarrage. Ce marquage attend le redéploiement ANH-82 pour la production. |

Fait le 1er octobre 2026 : déploiement sur l'environnement de développement,
essai de bout en bout avec un Pi en simulation complète. Reste à faire, dans
l'ordre logique : corriger 1, 2, 4 et 11 ; écrire des tests Convex ; déployer
en production. Le site a été ouvert contre le développement le 2 octobre 2026
(voir le [guide du tableau de bord](guides/guide-tableau-de-bord.md#94-ce-que-les-vrais-écrans-ont-montré-2-octobre-2026)). Voir aussi [securite.md](securite.md).

---

## 10. Tests automatisés

Les tests Convex s'exécutent **entièrement en mémoire** avec `convex-test` ; ils
ne touchent aucun déploiement et n'exigent ni réseau ni compte.

### Lancer

```bash
npm run test:convex
```

C'est aussi le job `convex-tests` de l'intégration continue, déjà requis.

### Les suites

| Fichier | Rôle |
|---|---|
| [`convex/auditLog.test.ts`](../convex/auditLog.test.ts) | Métadonnées et identifiant de requête, valeurs fermées et clés de détails, listes d'identifiants bornées ; énumération des accès au littéral `audit_log` (seul ajout par `audit()`, modules de lecture limités aux queries, aucun `patch`, `replace` ou `delete`), refus des assertions de type sur les identifiants d'écriture, absence de purge et classification des mutations à toute profondeur, migrations comprises ; limites décrites au §2. |
| [`convex/auditCompleteness.test.ts`](../convex/auditCompleteness.test.ts) | Un scénario par mutation sensible, passant par les fonctions enregistrées, avec effets et lignes attendues dans la même transaction ; toutes les actions observées, refus et rejeux sans ligne, arrêt actif et annulation en attente, absence des valeurs privées testées, source `operator` limitée aux chemins internes prévus et absente des routes HTTP. |
| [`convex/audit.test.ts`](../convex/audit.test.ts) | Lecture réservée aux administrateurs, séparation des organisations et des lignes globales, filtres combinés, bornes de période, pagination après filtrage, priorité de chaque index et libellés sans e-mail, y compris les références disparues. |
| `convex/test.setup.ts` | Fabriques partagées : un monde de **trois organisations** (Anheart et son admin ; le centre A avec son admin, deux gestionnaires, trois patients, deux machines ; le centre B avec son admin, un gestionnaire, un patient, une machine), un monde de machines avec de vraies clés pour les routes HTTP, et un monde « d'avant les organisations » pour la migration. Nom à deux points : non déployé. |
| `convex/authorization.matrix.ts` | La **matrice d'autorisation** : la politique de chaque fonction publique, une ligne par rôle, par côté quand l'accès dépend de la propriété, et par organisation. Nom à deux points : non déployé. |
| `convex/authorization.matrix.test.ts` | Parcourt la matrice : un test par cellule. |
| `convex/organizations.test.ts` | D'où viennent l'organisation et le rôle d'un appel : revendications acceptées et refusées, admin Anheart, premier passage d'un compte, et la transition avant et après `ANHEART_ORG_ID`. |
| `convex/organizationChoice.test.ts` | Ce que le site lit pour travailler dans une organisation (ANH-187) : raison du refus de l'organisation de l'appel, `org_id` du jeton, rôles portés par Clerk ; organisations proposées à la création d'une machine ; gestionnaires d'une organisation et leurs liens comptés dans celle-ci. |
| `convex/organizationIsolation.test.ts` | Ce que la matrice n'exprime pas : l'autre sens (le centre A sur le centre B), la même réponse pour un identifiant d'une autre organisation et pour un identifiant inconnu, les appels qui mêlent deux organisations dans leurs arguments, un compte membre de deux organisations (liens patient et machine fixés dans une seule), ce qu'une machine écrit, les lignes sans organisation. |
| `convex/multiOrganizationMigration.test.ts` | La migration : rattachement, appartenances, idempotence, lots, liaison avec `ANHEART_ORG_ID`. |
| `convex/httpRoutes.test.ts` | 12 des 14 routes machine enregistrées dans `http.ts` : corps mal formés sur toutes les routes POST, dont les deux de `recordHttp.ts` ; idempotence, liaison ressource-machine et filtrage des séances pour les 10 routes hors enregistrements. `GET /api/machine/records/status` et les cas métier des trois routes d'enregistrement sont exercés dans les suites dédiées. |
| `convex/launchProgrammeList.test.ts` | Contrat 1.12 : l'empreinte de la liste gardée avec les programmes, effacée par le corps d'une console antérieure, refusée en 400 sous une autre forme ; enregistrée sur un lancement auto et rendue par le poll (`null` sans) ; le départ armé sur la même liste, refusé `programme_changed` sur une autre, ou quand une seule des deux empreintes est connue (la séance échouée avec ce code, la machine laissée comme elle était, la même réponse à une confirmation répétée), armé quand aucune ne l'est ; un lancement expiré dit qu'il a expiré ; un lancement de banc armé quelle que soit l'empreinte ; la route `training/start` lit l'empreinte et répond 409. |
| `convex/programmeCatalog.test.ts` | ANH-138 : `GET /api/machine/programmes` et le rapport du catalogue de `POST /api/machine/profiles`. Sans clé, `not_configured` ; avec une paire Ed25519 créée pendant le test (aucune clé privée écrite nulle part), la signature se vérifie avec sa moitié publique et plus avec un octet changé ni une autre clé ; seuls les programmes publiés du catalogue Anheart, triés, avec les clés du document de profil de la console (`config/profiles.default.json`) et la version médicale ; `since` égal à la révision ne renvoie aucun programme ; `since` illisible, 400 ; clé inutilisable, `not_configured` et une erreur journalisée ; une clé machine inconnue, 401 ; la révision compte publications et retraits. Le rapport : gardé sur la machine, `null` pour les programmes de secours, effacé par le corps d'une console antérieure, et refusé en 400 sans rien écrire quand il est mal formé. |
| `convex/consoleAccess.test.ts` | ANH-152 : la forme d'un code (6 à 12 chiffres, ni répété ni suite) ; le code haché par scrypt avec ses paramètres et son sel, recalculé par le test, absent en clair de toute ligne et de l'audit, posé sur toutes les lignes de l'opérateur et repris par une machine activée ensuite ; refus d'un code mal formé, d'un compte qui n'est opérateur nulle part ; activation réservée aux admins et gestionnaires actifs de l'organisation de la machine, double activation et double désactivation sans effet ; tablettes : jeton montré une fois, seul son SHA-256 gardé, révocation, bornes ; `GET /api/machine/operators` : `not_configured` sans clé, signature vérifiée avec une paire créée pendant le test, seuls les opérateurs activés, avec code et encore membres, seules les tablettes non révoquées ; `operatorId` d'une séance locale gardé s'il est un opérateur de la machine, son nom servi par `getTrainingSession` ; un événement `device:<id>` accepté. Qui peut appeler chaque fonction : les lignes `consoleAccess.*` et `consoleCodes.setMyOperatorCode` de la matrice. |
| `convex/journalTrace.test.ts` | Le test d'acceptation de la synchronisation, côté Convex : il rejoue, dans l'ordre et aux mêmes instants, **les requêtes que la console du Pi a réellement envoyées** pendant son propre test d'acceptation (`contracts/fixtures/journal-sync-trace.json` : séance, coupure réseau à 3 min, console tuée à 5 min, retour du réseau à 8 min, machine datée de 1970). Convex doit répondre à chacune comme la trace l'a noté, et détenir à la fin chaque point 1 Hz et chaque événement une seule fois, et la fin avec sa raison. Le test du Pi échoue si le fichier n'est plus ce que la console envoie. |
| `convex/journalSync.test.ts` | Ce que Convex fait d'une séance envoyée tard ou deux fois : une ligne par point et par événement quel que soit le nombre d'envois, la route des événements et ses tailles. Puis deux consoles rejouées. Celle qui ne dit pas son âge (contrat 1.0) : rien ne change pour elle, horloge reculée de 10 min en cours de séance (tout est stocké), machine datée de 1970 déclarée en retard (jamais en direct, aucun point refusé). Celle qui dit son âge : borne de cohérence sur son propre axe, dates du serveur, données tardives lues comme tardives, rien de perdu. |
| `convex/legacyRecordingRetired.test.ts` | Retrait de l'ancien mode ECG : routes disparues (404), modules réduits à leurs lectures, aucune écriture dans `ecg_data` ni `session_summaries`, rien de planifié en fin de séance que le résumé provisoire d'ANH-89, la mutation de migration des séances restées ouvertes, et le refus par le schéma de `machines.config` (ANH-211). |
| `convex/sessionSummary.test.ts` | Les chiffres d'un résumé (ANH-89) sur des enregistrements de fixture écrits comme la console les écrit : durée, FC absente ou présente, temps en zone et ses bornes, vitesse, g aux deux rayons avec et sans géométrie, fenêtres de variation de g et chaque raison de ne pas juger un tic, verdicts et règle de fin, colonnes trouvées par leur nom, lignes illisibles, fichiers refusés ; temps en zone repris des compteurs de la console quand le manifeste porte les trois, valides, recompté sur les tics sinon, avec `zone.source` (`"console"` ou `"ticks"`) sur le seul résumé final (ANH-234). |
| `convex/sessionReports.test.ts` | Le résumé de bout en bout (ANH-89) : provisoire à la fin, final après le dépôt des trois fichiers, jamais remplacé par le provisoire, idempotent, enregistrement illisible, séance non terminée ou de l'ancien mode ; et qui lit le résumé et l'historique d'un pratiquant ; compteurs de la console retenus par le résumé final et l'historique (`zone.source: "console"`), recalcul (`"ticks"`) pour un enregistrement qui ne les porte pas, et résumé stocké sans `zone.source` toujours valide (ANH-234) ; note de nausée du retour dans l'historique, `null` sans retour (ANH-146). |
| `convex/sessionFeedback.test.ts` | Le retour du passager (ANH-146) : une ligne par séance, remplacée par la dernière écriture du passager ou de l'opérateur, dans les deux ordres ; fenêtre de 24 h à la milliseconde près, horloge simulée, pour le site et la machine ; séance d'atelier, non terminée ou de l'ancien mode refusée des deux côtés ; bornes de la saisie par la mutation du site ; événement `feedback` de la route des événements : ligne `operator`, aucune ligne `training_events`, refus d'un retour mêlé, double ou illisible, séance d'une autre machine, événements ordinaires inchangés ; valeurs sentinelles absentes des refus, de l'audit, des notifications, de `training_events` et des journaux ; export par organisation, identifiants seuls, chiffres du résumé ou `null`, pages de 100 au plus. Les droits, rôle par rôle, sont dans la matrice. |
| `convex/feedbackScale.test.ts` | L'échelle (ANH-146) : `convex/lib/feedback.ts` sert les valeurs de `contracts/feedback.json`, onze niveaux libellés en français et en anglais par échelle, aucun seuil ; un contrat mal formé refusé au chargement ; notes, ressenti et texte acceptés ou refusés à leurs bornes ; `detail` de la console en JSON strict à clés fermées. |
| `convex/rateLimits.test.ts`, `convex/rateLimitsSource.test.ts` | La limitation de débit et la taille des corps (ANH-166) : chaque limite du contrat partagé sur sa route (sa réserve, puis 429 avec l'attente, puis de nouveau acceptée, une autre machine jamais retenue), rien d'écrit pour un heartbeat refusé, la limite avant le corps, la demande d'arrêt jamais limitée, **1000 heartbeats en 10 s** limités sans erreur (2 acceptés, 998 refusés 429), les tailles (16 Kio exactement accepté, un octet de plus refusé, octets et non caractères, `Content-Length` trop grand ou trop petit), 601 points refusés avant d'en lire un, le plus grand lot valide accepté ; par compte, 60 écritures puis `rate_limited`, un refus rend son jeton, 5 lancements par minute, l'arrêt jamais limité, et **chaque** mutation et action publique de la matrice refusée une fois les écritures de son acteur épuisées, l'arrêt excepté. Le second fichier remplace `contracts/machine-api.json` par un autre et vérifie que les limites et les tailles le suivent, et que le module refuse de se charger sans la limite ou la taille d'une route qu'il borne. |
| `convex/contract.test.ts`, `convex/contractSource.test.ts` | Le contrat versionné (ANH-133) : 426 sur chaque route sans majeure servie sauf celle de la demande d'arrêt (qui répond avec la seule clé, sans rien écrire d'autre que la dernière utilisation de la clé), clé vérifiée avant le contrat, rien d'écrit de la machine, de ses séances ni de ses heartbeats pour une requête refusée (la dernière utilisation de la clé, elle, est écrite pour toute requête dont la clé est acceptée, au plus une fois par minute : §6), `server_contract_version` dans le poll, un code stable pour chaque refus, versions stockées à chaque heartbeat. Le second fichier remplace `contracts/machine-api.json` par un autre contrat et vérifie que le code le suit : la valeur est bien lue dans ce fichier. |
| `convex/crons.test.ts` | Le cron `check-offline-machines` (celui des clés expirées est dans `convex/machineKeys.test.ts`), qui ne touche aucune séance, et `interrupt-silent-sessions`, une autre tâche, toutes les minutes elle aussi (ANH-231). |
| `convex/interruptedSessions.test.ts` | La séance sans nouvelles (ANH-216) : marquée `interrupted` 10 min après la dernière nouvelle et pas avant, une seule fois ; marquée aussi quand la machine répond sans la nommer ; un lancement daté de sa confirmation ; ni l'ancien mode, ni `pending`, ni une séance finie touchés. Jamais marquée tant que sa machine la nomme (trois heures) ni pendant que ses points ou ses événements arrivent ; toujours `active: true` pour la machine ; rendue `active` par le heartbeat qui la nomme ; arrêt demandé transmis ; fin tardive acceptée avec sa date, mesures tardives stockées. Une machine ne ranime ni ne couvre la séance d'une autre ; lecture et arrêt réservés à ceux d'une séance active, jamais à un compte du centre B. Sous les limites d'une transaction Convex (`transactionLimits`), avec 507 séances muettes dont les heartbeats dépassent ce qu'une transaction peut lire (ANH-231, EX-3) : les machines passent hors ligne avec leur alerte sans qu'aucune séance change ; la tâche marque `INTERRUPT_BATCH` séances au plus par transaction, chaque page à sa propre heure, la suivante planifiée aussitôt, jusqu'à la dernière, et s'arrête sur une page vide ; mêlées aux muettes sur toutes les pages, les séances nommées par leur machine, ou avec un point, un événement, un départ confirmé ou une déclaration récents restent actives. Lien coupé 11 min pendant une séance (EX-5) : un lancement est refusé sur sa machine (`machine_offline`) et pour son pratiquant sur une autre (`rider_busy`), encore après le heartbeat qui nomme la séance (`machine_busy`, `rider_busy`), et accepté quand la machine revient sans la nommer. Borne d'une séance auto interrompue (ANH-233) : la marge est celle de `contracts/hold-bound.json` (le pire cas, calculé par `raspberry-pi/tests/test_hold_bound.py` avec le code et les fichiers de la console) ; le pratiquant reste tenu à `départ + totalDurationS + AUTO_RAMP_MARGIN_MS` et ne l'est plus une seconde après, où un lancement ailleurs est accepté et armé, la séance restant `interrupted`, sans fin, `active: true` pour sa machine ; la suppression de la machine (sa clé refusée, 401) ne le libère pas plus tôt ; une séance déclarée avec un départ daté un jour trop tôt par l'horloge de la machine est comptée depuis sa déclaration ; une séance manuelle (EX-2, décision ouverte), même avec une durée, ou auto sans durée le tient encore 30 jours après. `convex/armingRecheck.test.ts` vérifie la même borne pour la machine (`machine_busy`) comme pour le pratiquant, tenue à l'instant exact de la borne et levée une milliseconde après, sur un départ plus tardif que l'écriture de la ligne. |
| `convex/repeatedStartConfirmation.test.ts` | La confirmation répétée du départ (ANH-240), par la mutation interne et par la route réelle avec une vraie clé : 200 sans aucune écriture (documents entiers, journal d'audit, fonctions planifiées) pour un départ déjà confirmé dont la machine n'a rien envoyé, dans les 90 s qui suivent le départ daté par le serveur à la première confirmation (89 s et 90 s, mais 400 à 91 s, et la fenêtre comptée depuis un départ que la machine a daté avant sa confirmation), répété deux fois, y compris quand la machine est passée en ligne ou hors ligne entre-temps ou qu'un heartbeat ne nomme pas la séance ; refus inchangés, code et statut compris, pour une séance avec un point, un événement ou un heartbeat qui la nomme (reçu à la milliseconde même du départ compris), un arrêt demandé, terminée, échouée, annulée, interrompue, démarrée à la machine, d'une autre machine (même centre et autre centre) ou refusée à l'armement. |
| `convex/machineEdit.test.ts` | Ce que fait le formulaire de machine pour un gestionnaire : `machines.updateMachine` enregistre le nom et le lieu sans toucher aux liens, et `machines.assignMachineToGestionnaires` reste réservé à l'admin (ANH-155). |
| `convex/dashboard.test.ts` | Les compteurs du tableau de bord (ANH-159) au-delà de la matrice : ce qu'aucun chiffre ne compte (membre retiré, machine supprimée, séance close, autre organisation), ce que l'admin Anheart seul compte (lignes sans organisation, machine restaurée), les membres comptés comme des comptes (un patient de deux organisations compté une fois par l'admin Anheart et encore par le centre B, un compte gestionnaire dans un centre et patient dans l'autre compté une fois en tout et une fois dans chaque rôle, une seconde appartenance inactive écartée, des rôles dont la somme est le total pour un admin d'organisation), de quoi sont faits les chiffres d'un gestionnaire, et une machine silencieuse que sa fiche dit encore en ligne, remise au site avec son dernier signal et `serverNow` pour qu'il la juge hors ligne. |
| `convex/dashboard.cost.test.ts` | Ce que lit un appel de `dashboard.counters` (ANH-226), mesuré en mémoire sur deux jeux réalistes (« aujourd'hui », « cible ») : documents, plages d'index et octets par rôle. Pour l'admin Anheart, exactement l'appelant, les appartenances actives, les machines non supprimées et les séances ouvertes, en 7 plages. Rien de plus quand s'ajoutent séances terminées, machines supprimées, appartenances inactives ou heartbeats. Rien de plus pour un admin, un gestionnaire ou un patient d'un centre quand un autre centre grossit. Au jeu « cible », moins de 10 % des limites d'un appel. Le résultat mesuré est celui que reçoit le site. |
| [`convex/programmes.test.ts`](../convex/programmes.test.ts) | Le catalogue de programmes (ANH-137) : chaque cas de `contracts/programme-validation-cases.json` passé à `programmes.create`, même verdict et même message que le Pi, rien d'écrit sur un refus ; le critère d'acceptation (jog 145-155, 30 min, créé, refusé à son auteur, validé par un second admin, publié avec sa copie, lu par un gestionnaire qui ne peut pas l'écrire) ; transitions refusées hors de leur état, validation refusée au créateur et au dernier rédacteur, sans rapport, sans version médicale enregistrée ou pour une autre version, signature mal formée ; `profileId` unique ; rapport refusé par type, taille et âge ; programme retiré hors du catalogue publié. Les droits, rôle par rôle, sont dans la matrice. |
| `convex/completeness.test.ts` | Échoue si une fonction publique ou une route n'a pas de cellule de matrice, si une fonction n'a aucune cellule appelée depuis une autre organisation, ou si une fonction qui prend un identifiant n'a pas de cellule `foreign`. |
| `convex/machineAuth.test.ts`, `convex/machineCredential.test.ts` | Authentification et clés machine (ANH-121, complétés par ANH-132). ANH-238 EX-8 : le schéma refuse `machines.apiKey` et `machines.apiKeySelector` ; une clé absente, inconnue, dont la ligne a quitté la table, révoquée ou expirée reçoit 401 sur les 14 routes et ne donne rien aux deux queries, quand une clé valide de la même machine les ouvre. Leur monde est un déploiement mono-organisation après migration, sans revendication d'organisation. |
| `convex/machineKeys.test.ts` | Les clés d'une machine (ANH-165), sur le même monde : première clé dans la table et rien sur la machine ; rotation (les deux clés valides pendant le chevauchement, l'ancienne refusée à la milliseconde de sa fin dans le test en mémoire, sans cache de Convex, heartbeats continus à travers le changement de clé, chevauchement 0, expiration jamais allongée, autre machine intacte) ; tâche des clés expirées ; révocation immédiate sur chacune des routes machine, avant la limite de débit ; expiration et ses bornes ; machine supprimée ou désactivée ; `lastUsedAt` écrit au plus une fois par minute et l'authentification qui ne fait que lire ; la liste de la fiche sans aucun secret ni journal qui en contienne ; les deux fonctions de ligne de commande ; 55 rotations dans le même chevauchement et toutes les 56 clés listées, histoire révoquée bornée aux frontières 49, 50 et 51 clés non révoquées. |
| `convex/machineKeyClock.test.ts` | ANH-238 : l'expiration jugée à l'horloge de l'action même avec une query en cache (les deux portes, les 14 routes, avant le contrat et la limite) ; un échec d'écriture de `lastUsedAt` ne change aucune réponse et se rattrape à la requête suivante ; un heartbeat refusé 426 écrit la dernière utilisation sans prendre de jeton. |
| `convex/trainingPrivacy.test.ts` | Confidentialité des mesures live et des séances (ANH-71), sur le même monde mono-organisation migré. |
| `convex/sessionLists.test.ts` | Les listes de séances (ANH-158) : 300 séances sur les trois machines des deux centres, commencées dans un autre ordre que celui de leur écriture, certaines au même instant, d'autres sans organisation ou montées par un pratiquant de l'autre centre. Chaque acteur les lit par pages de 50 et reçoit exactement celles que la règle de §3 lui ouvre, du début le plus récent au plus ancien : sans filtre, par statut, par pratiquant, par machine ; puis `listSessions`. Et ce que la règle écarte : une séance dont la machine est d'une autre organisation, une machine gérée dans une autre organisation ou disparue. |
| `convex/gestionnaireMachines.test.ts` | `machines.setGestionnaireMachines` : deux gestionnaires sur une machine (retirer l'un ne touche pas l'autre), ajout, liens existants conservés, refus sans écriture (ANH-154). Machine absente de la table : lien orphelin retiré, nommé ou non, sans le compter dans le retour au site mais en le listant dans l'audit, y compris pour un nettoyage seul ; liens orphelins de l'autre organisation gardés et refus sans nettoyage ni audit (ANH-232). Machine supprimée : ni listée ni comptée sur la fiche, lien gardé qu'elle soit nommée ou non, jamais liée ; `assignMachineToGestionnaires` et `createMachine` : une ligne par gestionnaire même envoyé deux fois, lignes gardées, propriétaire = premier gestionnaire gardé (ANH-194). |
| `convex/errors.test.ts` | La table `convex/lib/errors.ts` : chaque code a sa traduction française et anglaise, aucune traduction sans code ; recherche textuelle des codes écrits en place dans un `new ConvexError("code")` ou `new ConvexError({ code: "code", ... })` pour vérifier leur présence dans la table (littéraux entre guillemets doubles, une lettre minuscule puis des minuscules, chiffres ou `_`, champ `code` en tête d'objet). Les codes de `refusal(...)` sont contraints par le type `DashboardErrorCode` ; ceux de `machineError(...)` relèvent du contrat machine via `MachineErrorCode`, pas de cette recherche. Plus aucune `Error` simple dans `users.ts` et `machines.ts` hors du heartbeat interne (ANH-194) ; la connexion et les refus d'organisation par code, plus aucune phrase dans `softwareReleases.ts`, `notifications.ts` et `training.ts` (ANH-90). Pour `training.ts`, garde-fou AST contre tout import nommé de `ConvexError` (tout module, alias et type compris), ses accès via l'espace de noms de `convex/values`, toute construction ou appel d'`Error`, `TypeError`, `RangeError`, `SyntaxError`, `ReferenceError`, `EvalError`, `URIError`, `AggregateError` (nus ou via `globalThis`, même entre parenthèses, `globalThis` compris) et leurs clauses `extends`, toute construction ou appel de l'identifiant `ConvexError` ou d'une propriété `ConvexError` (tout objet ou import, littéral ou variable, parenthèses retirées). Liste blanche des `throw`, parenthèses retirées : seuls les appels directs de `refusal(...)` ou de `machineError(...)` et les identifiants (`throw err`) sont autorisés. Extraits positifs et négatifs, commentaires et chaînes inertes ignorés. Le contenu des identifiants propagés et, entre autres, les constructions indirectes sans `throw` par alias locaux, déstructuration d'espace de noms, `Reflect.construct`, `import()` dynamique ou accès calculés restent hors portée ; liste non exhaustive (ANH-237). |
| `convex/notifications.test.ts`, `convex/notificationEmails.test.ts` | Alertes aux gestionnaires : destinataires, événements, regroupement, lectures autorisées, choix par défaut, langue et corps envoyé sans donnée de santé (sentinelles MEN-13), purge et suppression avec le compte. ANH-237 : livraison isolée, reprises bornées, erreurs HTTP et réseau, contrat REST exact, clé absente de toutes les tables et arguments planifiés. Horloges simulées et `fetch` simulé : aucun appel à Resend. |
| `convex/gestionnairePatients.test.ts` | `users.assignPatientsToGestionnaire` : ajout seul, retrait seul, les deux, liste inchangée (aucune ligne réécrite), identifiant répété, patient d'une autre organisation traité comme un compte inconnu, admin d'une autre organisation refusé comme pour un gestionnaire inconnu, deux enregistrements successifs (ANH-208). |
| `convex/softwareReleases.test.ts` | Le registre des versions : ce que `recordRelease` accepte et refuse, une ligne par version, et chaque case de la règle « quelle machine reçoit quelle version » (ANH-134). |
| `convex/cloudVersion.test.ts` | La constante `CLOUD_VERSION` est celle de `convex/VERSION` et celle que répond le code déployé (ANH-134). |
| `convex/incidents.test.ts` | Le registre des incidents (ANH-145) : la règle de gravité, cas par cas ; un seul incident pour un arrêt d'urgence, une exception du tic ou un défaut du variateur tels que la console les écrit (verdict puis fin), dans les deux ordres d'arrivée, et le niveau d'une fin dont le verdict n'arrive jamais ; le compte borné des seuls incidents `high`, la liste d'un gestionnaire par date, le périmètre, la date d'un enregistrement refusé sur l'axe de la machine, l'auteur de la cause à la clôture, le préfixe des refus de pré-vol lu dans le contrat ; ce qui ouvre un incident pour chaque `kind` (verdict `QUICK_STOP` ou `GO_SILENT` séance continuant, action inconnue, défaut du variateur, fins `emergency_stop`, `tick_exception` et `safety_verdict` avec ou sans verdict reçu, troisième refus de pré-vol de suite, enregistrement refusé) et ce qui n'en ouvre pas ; un seul incident pour un événement envoyé deux fois ou une fin renvoyée ; l'alerte aux seuls admins Anheart ; le blocage (lancement refusé `incident_open` ouvert puis analysé, accepté une fois clos, banc toujours possible, offre retirée et départ refusé 409 à l'armement) et le compte du poll ; la fiche (événements à 60 s, noms) et les bornes de l'analyse et de la clôture ; l'acceptation du ticket (`hr_critical` avec une personne à bord). Les droits sont dans la matrice. |

### Lire la matrice

Chaque entrée de `authorization.matrix.ts` décrit une fonction publique :
son identifiant (`module.fonction`), son type, une fonction `build` qui prépare
les arguments, et une liste de `cases`. Une cellule est un acteur nommé avec
une portée et un résultat attendu.

Les acteurs : `anonymous` ; `admin` (admin de l'organisation Anheart) ; au
centre A, `orgAdmin`, `manager`, `otherManager`, `patient`, `otherPatient`,
`stranger` ; au centre B, `orgBAdmin`, `orgBManager`, `orgBPatient`. Chacun
porte les revendications `org_id` et `org_role` qu'un jeton Clerk porterait
pour lui : la matrice tourne comme un déploiement configuré.

Les portées : `self` (soi-même), `own` (une ressource à laquelle l'acteur est
lié, dans son organisation), `other` (une ressource de la **même** organisation
à laquelle il n'est pas lié), `foreign` (une ressource d'une **autre**
organisation, désignée par son identifiant).

Les résultats :

- `refuse` : l'appel lève une erreur, avec, si utile, ce qu'elle doit dire :
  le code stable pour `users.ts`, `machines.ts`, les contrôles de rôle et le
  code `rate_limited` d'un compte au-delà de sa limite (table
  `convex/lib/errors.ts`, [§5](#5-autres-fonctions-publiques) ; limites en
  section 6), un extrait du message anglais pour les autres ; les routes
  machine ont leurs propres codes, section 6 ;
- `success` : l'effet ou la donnée renvoyée est vérifié ;
- `empty` : la requête renvoie `null`, `[]` ou une page vide (pas d'accès, rien
  n'est exposé) ;
- `filtered` : la liste renvoyée contient la donnée du demandeur et exclut
  celle des autres.

Une cellule marquée `knownDefect` est un **défaut inoffensif connu** : le test
affirme la politique **voulue** et tourne avec `it.fails`, donc il passe tant
que le défaut existe et échoue bruyamment le jour où le comportement est corrigé.
Aucune cellule ne l'est plus. La dernière, `sessions.listSessions` qui
appliquait la limite avant le filtre par droits et pouvait cacher à un patient
sa propre séance, est une cellule ordinaire depuis ANH-158 : avec une limite de
deux et trois séances plus récentes d'un autre pratiquant, le patient et son
gestionnaire voient encore la leur. Celles de
`sessionSummaries.getSummaryWithEcg` ne le sont plus depuis ANH-183 : la
requête renvoyait le document stocké, que son validateur de retour refusait,
et échouait pour tout lecteur autorisé ; elle renvoie maintenant les champs
déclarés.

Chaque cellule agit sous l'identité de son acteur (sujet = acteur). Une fonction
dont la règle lit une revendication du jeton (par exemple l'e-mail vérifié de
l'appelant pour `users.linkPatientToClerk`) ajoute ces revendications par un
`claims` optionnel sur l'entrée. Elles s'ajoutent à l'identité de l'acteur sans
jamais remplacer ni son sujet ni son organisation, et l'acteur `anonymous`
n'en porte aucune : `as` refuse ces cas.

Chaque fonction publique a au moins une cellule jouée par un membre du centre
B, et chaque fonction qui prend l'identifiant d'une ressource a une cellule
`foreign` : appelée du centre B avec un identifiant du centre A, elle refuse,
ne renvoie rien, ou ne renvoie que le centre B. Aucune cellule `foreign` n'a le
résultat `success`. `completeness.test.ts` vérifie ces trois points.

### Ajouter une fonction ou une route

- Nouvelle fonction publique (`query`/`mutation`/`action`) : ajouter une entrée
  dans `authorization.matrix.ts` (identifiant, `ref`, `build`, `cases`, et un
  `onSuccess`/`onFiltered` qui vérifie le comportement), avec une cellule
  `foreign` si elle prend un identifiant, sinon `completeness.test.ts` échoue.
- Nouvelle table : lui donner `organizationId` et l'index `by_organization`,
  écrire l'organisation sur le serveur (jamais depuis un argument), et
  l'ajouter à la migration si des lignes existent déjà. Exception : une table
  dont chaque ligne n'est lue qu'à travers sa machine, dont l'organisation
  est relue à chaque appel (`machine_heartbeats`, `machine_api_keys`).
- Nouvelle route de `http.ts` : l'ajouter à `ROUTE_COVERAGE` et lui écrire un
  test dans `httpRoutes.test.ts`, sinon la gate de complétude échoue.

---

## 11. Versions et compatibilité

Le contrat entre une machine et Convex porte un numéro `majeure.mineure`. Sa
définition unique est le fichier [`contracts/machine-api.json`](../contracts/machine-api.json)
à la racine du dépôt : `convex/lib/contract.ts` le lit directement (version,
nom de l'en-tête, liste des codes d'erreur), et les constantes de
`raspberry-pi/src/contract.py` y sont épinglées par les tests du Pi.

| Règle | Effet |
|---|---|
| Même **majeure** des deux côtés | Les deux se parlent. |
| **Mineure** différente, même majeure | Acceptée dans les deux sens : dans une majeure, chacun ne s'appuie que sur ce que toutes ses mineures fournissent. L'ordre de mise à jour reste celui de [deploiement.md, section 3.4](deploiement.md#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles) : Convex d'abord, y compris quand seul le contenu d'un fichier déposé s'enrichit. |
| Majeure de la machine absente, illisible ou non servie | Convex répond **426** `contract_unsupported` à 16 des 17 routes machine (toutes **sauf** `GET /api/machine/training/status`), sans rien lire ni écrire d'autre que la dernière utilisation de la clé ([§6](#6-routes-http-machine-convexhttpts)). |
| Arrêt venu du tableau de bord | Il traverse toutes les versions : la route `training/status` répond avec la seule clé, et le Pi arrête sa séance sur `stopRequested: true` ou `active: false` d'une réponse de n'importe quelle majeure, version absente comprise. C'est tout ce qu'il retient d'une réponse d'une autre majeure. |
| Majeure du serveur différente de celle de la machine, ou non annoncée | Le Pi **n'arme aucun lancement distant** venu de cette réponse, l'affiche sur la console et renvoie le lancement comme séance échouée (voir [raspberry-pi.md](raspberry-pi.md#14-versions-et-compatibilité)). |

Une évolution compatible (un champ optionnel de plus, un code d'erreur de plus)
monte la **mineure**. Tout ce qui change le sens d'un champ existant, en retire
un, ou rend obligatoire ce qui ne l'était pas, monte la **majeure** : les deux
côtés doivent alors être livrés ensemble, et une machine restée sur l'ancienne
majeure est refusée au lieu d'être comprise de travers.

### Dépôt complet des séances (ANH-130)

`session_record_files` rattache chaque fichier à sa séance, sa machine et son
organisation, avec chemin relatif, identifiant Storage privé, taille, SHA-256,
date d'envoi et verdict de vérification. L'index séance/chemin garantit les
reprises idempotentes. `session_record_uploads` réserve les envois par nonce ;
`session_record_manifest_pages` borne l'inventaire et `record_upload_sweeps`
garde le point de reprise du nettoyage des réponses perdues.

Les trois routes machine du contrat 1.2 utilisent l'authentification machine
existante et refusent une séance non close, étrangère ou supprimée. Le manifeste
doit être vérifié avant les autres fichiers. La vérification asynchrone lit les
octets Storage et compare taille et SHA-256 ; elle n'efface jamais un objet dont
la réservation n'est pas propriétaire. `recordStorage.list` et le téléchargement
JWT `/api/records/download` contrôlent l'utilisateur et l'accès à la machine.
La suppression exige `admin` ou `org_admin`. Quand le manifeste, `ticks.csv`
et `events.jsonl` d'une séance sont tous vérifiés, son résumé final est
calculé ([`session_summaries_v2`](#session_summaries_v2--résumé-dune-séance-dentraînement-anh-89)). Les limites, la reprise, la purge
et les réservations conservées sont détaillées dans
[enregistrement.md](enregistrement.md#dépôt-vérifié-dans-convex).

Une console 1.2 face à un serveur antérieur garde ses fichiers localement lorsque
les routes de dépôt répondent 404. La télémétrie continue selon les capacités
de ce serveur. Aucune confirmation de dépôt n'est fabriquée.

#### Compteurs de zone et ordre de déploiement (ANH-234)

Le manifeste déposé est validé par `depositManifest`
(`convex/lib/recordStorage.ts`), dont l'observation finale est un objet
strict : une clé inconnue y fait refuser le manifeste. Depuis ANH-234, il
accepte dans `end_observation` les trois compteurs de zone que la console
écrit à la fermeture (`zone_in_s`, `zone_above_s`, `zone_below_s`,
[enregistrement.md](enregistrement.md#contexte-commun-aux-deux-producteurs)) :
chacun facultatif, `null` ou un nombre fini positif ou nul. Un manifeste sans
eux est accepté comme avant ; une valeur négative, non finie, une chaîne ou
une autre clé inconnue le font refuser (`invalid_manifest`). Le résumé final
les reprend ([`session_summaries_v2`](#session_summaries_v2--résumé-dune-séance-dentraînement-anh-89)).
Le contrat machine (`contracts/machine-api.json`) ne change pas : les routes
et leurs corps sont les mêmes, seul le contenu du fichier déposé s'enrichit.

**Ordre de déploiement pour ANH-82 : Convex d'abord, puis l'image du Pi qui
écrit ces champs.** Une console plus ancienne, sans les compteurs, reste
acceptée par le nouveau Convex ; ses séances gardent le recalcul
(`source: "ticks"`).

Dans l'ordre inverse, une console récente face à un Convex qui ne connaît pas
encore ces champs perd ses dépôts de fichiers, pas ses données. Les séances
manuelles sont touchées aussi : la console écrit les trois clés avec chaque
observation de fin, à `null` sans programme (un enregistrement clos sans
observation de fin n'en porte aucune), et l'ancien Convex refuse une clé
inconnue quelle que soit sa valeur :

- `records/upload-url` répond 200 avec la réservation, et `records/commit`
  répond 200 (`accepted: true`) : la vérification est asynchrone.
  `recordVerification.verify` refuse ensuite le manifeste
  (`invalid_manifest`), efface l'objet déposé, et la séance passe à
  `record: "rejected"`. Aucun autre fichier n'est accepté tant que le
  manifeste n'est pas vérifié.
- `RecordDeposit` (`raspberry-pi/src/record/deposit.py`) lit ce refus dans
  `records/status` et renvoie le même manifeste avec une nouvelle
  réservation. Un fichier refusé et renvoyé tel quel ne compte pas comme un
  succès, même quand chaque envoi reçoit 200 : ce seul enregistrement attend
  2 s avant son essai suivant, puis 4, 8 et ainsi de suite jusqu'à 300 s
  (`MIN_BACKOFF`, `MAX_BACKOFF`), et repasse après les enregistrements
  suivants ; un enregistrement nouveau ou sain est essayé sans attendre. Chaque renvoi remplace la ligne refusée et
  repasse la séance à `partial` (`attachUpload`, `convex/recordStorage.ts`)
  avant que la vérification ne la remette à `rejected` : le statut bascule à
  chaque renvoi, et un objet de manifeste est stocké puis effacé à chaque
  fois, au plus une fois toutes les cinq minutes une fois le recul monté.
- Rien n'est perdu : l'enregistrement reste sur la carte du Pi, sans
  marqueur de dépôt, et la purge locale ne touche jamais un enregistrement
  non confirmé ([enregistrement.md](enregistrement.md#dépôt-vérifié-dans-convex)).
  La télémétrie et la fin de séance passent par leurs routes habituelles :
  le résumé provisoire existe.
- Dès que Convex accepte les champs, l'envoi suivant du même manifeste est
  vérifié, la séance redevient `partial` puis `complete`, et le résumé final
  est calculé avec les compteurs de la console.

Revenir à une image du Pi antérieure après avoir écrit ces champs laisse
les enregistrements concernés sur le disque sans les déposer : son lecteur
refuse lui aussi une clé qu'il ne connaît pas, et passe à l'enregistrement
suivant. Son lecteur pour le tableau de bord, `read_head`
(`raspberry-pi/src/record/upload.py`), refuse aussi ces manifestes : un
enregistrement dont la télémétrie ou la fin n'était pas encore envoyée
n'est plus rattaché, et ce qui en restait ne part plus (`RecordUplink._next`,
`raspberry-pi/src/record_uplink.py`, le laisse de côté à chaque démarrage).

#### Source STO dans le manifeste (ANH-92)

`depositManifest` accepte aussi `sto_source`, la valeur de `STO_SOURCE` de la
console (`none`, `sim_ready`, `sim_open`, `drive_input` ou
`bridged_declared`), `null` (simulation) ou absente (enregistrement
antérieur) ; toute autre valeur fait refuser le manifeste
(`invalid_manifest`). `bridged_declared` dit qu'aucun arrêt d'urgence
matériel n'existait pendant la séance
([enregistrement.md](enregistrement.md#manifeste)). Le résumé l'ignore et le
site ne l'affiche pas. Le contrat machine ne change pas, pour la raison
donnée pour les compteurs de zone. Même ordre de déploiement : Convex d'abord, puis l'image du Pi ; dans
l'ordre inverse, la console écrit le champ dans chaque manifeste et perd ses
dépôts de fichiers comme décrit ci-dessus, sans rien perdre sur sa carte.

### Ce que chaque mineure ajoute

Les trois plafonds par machine ajoutés par ANH-228 gardent le contrat `1.6`
inchangé : aucun champ ni code nouveau, `429 rate_limited` existe depuis
`1.4`. Une console `1.4` ou plus retient la route avec `PacedTransport` ; une
plus ancienne qui relit le journal, dont `pi-1.0.0`, lit le 429 comme une
réponse retenue. Les versions de développement qui envoyaient de mémoire
sont décrites ci-dessous.

| Mineure | Ajouts, tous compatibles |
|---|---|
| `1.19` | La vitesse d'une séance de banc lancée du site, réglée depuis le site ([entrée `bench_target`](../contracts/machine-api.json)) : `training.setBenchTarget` l'enregistre sur la séance, pour qui peut lancer un banc sur la machine, et la réponse de `GET /api/machine/training/status` porte `benchTarget: {motorRpm, seq}`. La console 1.19 de ce dépôt applique chaque demande une fois, comme une cible manuelle donnée à sa page ; une console antérieure ignore le champ, et le site refuse la demande à une machine qui n'a pas annoncé 1.19 (`machine_contract_too_old_for_target`). Ordre de déploiement : Convex, puis l'image du Pi. |
| `1.18` | La mise en service d'une machine (ANH-115, [entrée `machine_commissioning`](../contracts/machine-api.json), [§6](#la-mise-en-service-dune-machine-contrat-118-anh-115)) : la route `POST /api/machine/commissioning`, une toutes les 30 s par machine, 16 Kio au plus ; le code d'erreur `commissioning_refused` (409). Un serveur antérieur répond 404. Ordre de déploiement : Convex, puis l'image du Pi. |
| `1.17` | L'appairage d'une console par un code à usage unique (ANH-115, [entrée `machine_pairing`](../contracts/machine-api.json), [§6](#lappairage-dune-console-contrat-117-anh-115)) : la route `POST /api/machine/pair {code, serialPi}`, sans clé (`machine_key_exempt_routes`), sous un seau global de 20 par minute ; le code d'erreur `pairing_refused` (401). La console 1.17 de ce dépôt l'appelle depuis son écran de mise en service, tant qu'elle n'a pas de clé ([raspberry-pi.md, 12.8](raspberry-pi.md#128-la-mise-en-service-par-code-dappairage-anh-115)) ; un serveur antérieur répond 404. Ordre de déploiement : Convex, puis l'image du Pi. |
| `1.16` | Le défaut variateur qui attend son intervention (ANH-149, [entrée `drive_interventions`](../contracts/machine-api.json), [carnet de bord](#machine_logbook--carnet-de-bord-des-machines-anh-149)) : la réponse de `GET /api/machine/training/poll` porte `drive_interventions_due`, le nombre de défauts variateur de la machine qui attendent leur intervention, à toute console ; la console 1.16 de ce dépôt le lit dans son pré-vol et ferme tout départ avec une personne à bord tant qu'il n'est pas nul, plus strictement que le serveur. Un refus à l'armement de plus en **409**, `drive_intervention_required`, pour un lancement auto seulement : il était dit `incident_open` avant 1.16, code qui ne dit plus qu'un incident grave ouvert. Une console antérieure ignore le champ et ne connaît pas ce code : sur ce 409 elle n'arme pas, n'envoie pas de fin, et montre la phrase générique qui le nomme, `depart distant refuse (HTTP 409, drive_intervention_required)` ; son indicateur de liaison ne le reconnaît pas et le note jusqu'au poll suivant. Ordre de déploiement : Convex avant l'image du Pi. |
| `1.15` | La configuration de la machine tenue dans Convex (ANH-141, [entrée `machine_config`](../contracts/machine-api.json), [§6](#la-configuration-signée-contrat-115-anh-141)) : la route `GET /api/machine/config`, non limitée en débit, qui répond la révision en vigueur signée avec le niveau de validation de la machine, ou `not_configured` sans clé ; la route `POST /api/machine/config/applied {revision, hash, refusal?}`, limitée à 1 toutes les 10 s ; `config_hash` du heartbeat gardé (`machines.configHash`). Aucun code d'erreur nouveau. La console 1.15 de ce dépôt demande la route au repos, applique la révision et le dit ; tant qu'elle n'a appliqué aucune révision, elle envoie `config_hash: null`. Ordre de déploiement : Convex, puis la clé de signature dans Convex, puis l'image du Pi. |
| `1.14` | L'état de la chaîne STO et de l'horloge dans la santé du heartbeat (ANH-92, ANH-148, [entrée `health_state`](../contracts/machine-api.json), [Santé machine](#santé-machine-anh-148)) : `sto_state`, `sto_source`, `clock_trusted` et `clock_max_error_s`, facultatifs et nullables, que la console n'envoie qu'à un serveur qui a annoncé 1.14 ou plus. Aucun code d'erreur nouveau. Ordre de déploiement : Convex avant l'image du Pi. |
| `1.13` | La connexion nommée à la console (ANH-152, [entrée `operator_list`](../contracts/machine-api.json), [§6](#la-liste-des-opérateurs-signée-contrat-113-anh-152)) : la route `GET /api/machine/operators`, non limitée en débit, qui répond la liste signée des opérateurs et des tablettes de la machine, ou `not_configured` sans clé ; `actor` d'un événement peut valoir `device:<id>` ; `POST /api/machine/training/local` accepte `operatorId`, gardé s'il est un opérateur de la machine, `operatorName` restant exigé. Aucun code d'erreur nouveau. Ordre de déploiement : Convex, puis la clé de signature dans Convex, puis l'image du Pi. |
| `1.12` | Le lancement auto lié à la liste de programmes d'où il a été fait ([entrée `launch_programme_list`](../contracts/machine-api.json), [§6](#lancement-lié-à-la-liste-de-programmes-contrat-112)) : `profilesDigest` dans le corps de `POST /api/machine/profiles` et de `POST /api/machine/training/start`, facultatif, et dans le lancement auto du poll ; un refus à l'armement de plus en **409**, `programme_changed`, pour un lancement auto seulement. Ordre de déploiement : Convex avant l'image du Pi. |
| `1.11` | Le catalogue de programmes signé vers les machines (ANH-138, [entrée `programme_catalog`](../contracts/machine-api.json), [§6](#le-catalogue-signé-contrat-111-anh-138)) : la route `GET /api/machine/programmes?since=`, non limitée en débit, qui répond le texte du catalogue et sa signature Ed25519, ou `not_configured` sans clé ; trois champs facultatifs dans le corps de `POST /api/machine/profiles`, `catalogRevision`, `accepted` et `rejected`. Aucun code d'erreur nouveau. Ordre de déploiement : Convex, puis la clé de signature dans Convex, puis l'image du Pi qui porte sa moitié publique. |
| `1.10` | Le registre des incidents (ANH-145, [entrée `incidents`](../contracts/machine-api.json)) : la réponse de `GET /api/machine/training/poll` porte `incidents_open_high`, le nombre d'incidents de gravité haute de la machine ouverts ou analysés, à toute console. Un refus à l'armement de plus en **409**, `incident_open`, pour un lancement automatique seulement. Ordre de déploiement : Convex avant l'image du Pi. |
| `1.9` | Le lancement d'une séance de banc lestée depuis le site (ANH-250, [entrée `bench_launch`](../contracts/machine-api.json)) : le poll porte `mode` (`auto` pour un lancement auto, à côté de ses champs de toujours ; `bench` pour `{sessionId, mode, occupancy: "ballast", ballastKg, notes, operatorName}`). Un lancement de banc n'est offert qu'à un poll qui annonce 1.9 ou plus, et n'est créé que pour une machine dont le dernier heartbeat l'a annoncé (`machine_contract_too_old` sinon). Un refus à l'armement de plus en **409**, `machine_busy`, pour un lancement de banc seulement. Le manifeste d'enregistrement peut porter `ballast: {mass_kg}` ; le dépôt l'accepte, un manifeste sans lui reste valide. Ordre de déploiement : Convex avant l'image du Pi. |
| `1.8` | Une confirmation répétée de `POST /api/machine/training/start` pour un départ déjà confirmé, dont la machine n'a encore rien envoyé (ni point, ni événement, ni heartbeat qui nomme la séance, ni fin) et dont l'arrêt n'a pas été demandé, répond **200** sans rien changer dans les 90 s qui suivent le départ daté par le serveur à la première confirmation (ANH-240) ; tout autre cas reste refusé comme avant. La console garde l'offre restée sans réponse que le poll ne propose plus, pour cette séance seulement et 60 s au plus après le clic ; l'offre n'est plus confirmable dès que le serveur refuse, et disparaît au poll suivant qui ne la propose plus. Aucun champ ni code nouveau. |
| `1.7` | Le retour du passager après une séance (ANH-146) : un événement `kind: "feedback"`, seul dans sa requête, sur `POST /api/machine/training/events`, stocké dans `session_feedback` et jamais dans `training_events` ([entrée `feedback_events`](../contracts/machine-api.json), [§6](#routes-utilisées-par-la-console-locale-raspberry-pisrccloud_syncpy)). Trois codes en **400** : `feedback_not_eligible`, `feedback_session_not_ended`, `feedback_window_closed`. Rien ne change pour les autres événements ni les autres routes. |
| `1.6` | Trois refus à l'armement en **409** : `rider_not_fit`, `fitness_expired`, `consent_missing`. Le poll et la tâche de chaque minute appliquent le même contrôle. Le roster ajoute `fit` (booléen), `fitnessValidUntil` (ms Unix ou `null`), `consent` (booléen) et `fitnessQuestionnaireVersion` (chaîne de la saisie validée qui rend `fit` vrai, sinon `null`), sans réponses ni notes. Leur définition est dans [`contracts/machine-api.json`, entrée `roster`](../contracts/machine-api.json) ; une console qui ne reçoit pas ces champs considère le passager non apte et sans consentement. La porte locale `cleared_to_board` applique ce contrôle avant tout départ avec personne à bord. |
| `1.5` | `POST /api/machine/training/start` peut répondre **409** avec l'un des sept codes de refus à l'armement (`arming_refusals` du contrat partagé) : le lancement est revérifié au moment où la machine l'arme et la séance passe `failed` avec ce code (ANH-144). Le poll n'offre plus un lancement expiré, qui expire dans moins de 45 s, ou que ces contrôles refuseraient. |
| `1.4` | Deux codes d'erreur : `rate_limited` (429, avec `retryAfterMs` et `Retry-After`) sur les routes limitées par machine, et `payload_too_large` (413) pour un corps au-delà de la taille de sa route ou un lot de plus de 600 points ou 200 événements (400 avant). Bornes de `seq` (999 999) et de `t` (entier) d'un événement. La liste des limites et des tailles est dans le contrat partagé (`rate_limits`, `max_body_bytes`). |
| `1.3` | Le heartbeat annonce `server_contract_version`. La console vérifie cette annonce pour son état de liaison, même sans programmes. Une réponse sans version lisible affiche un contrat inconnu. |
| `1.2` | `POST /api/machine/records/upload-url`, `POST /api/machine/records/commit` et `GET /api/machine/records/status` : dépôt complet et vérification des enregistrements clos. Les consoles antérieures restent compatibles mais ne déposent pas les fichiers. |
| `1.1` | La route `POST /api/machine/training/events`. La réponse `{stored, duplicates, rejected}` de `training/telemetry` (au lieu de `{stored}`), qui n'écrit plus deux fois le même point. Les champs facultatifs `startedAt` et `sessionAgeMs` de `training/start`, et `sessionAgeMs` de `training/local` : c'est `sessionAgeMs` qui fait dater la séance par le serveur et borner ses points ([Deux horloges](#deux-horloges)). |
| `1.0` | Le contrat de départ. |

Une console restée en `1.0` fonctionne sans changement avec un Convex `1.1` :
elle n'envoie aucun des champs ajoutés, ne lit pas ceux de la réponse, et
n'appelle pas la route des événements. Ses séances sont datées, stockées et
servies comme avant ; la seule différence est qu'un lot qu'elle renvoie n'est
plus stocké deux fois.

#### Retour du passager et ordre de déploiement (ANH-146)

**Convex d'abord, puis l'image du Pi.** Un serveur `1.6` ne connaît pas le
détournement : il stockerait un événement `feedback` comme un événement
ordinaire, c'est-à-dire des données de santé dans `training_events`. Une
console `1.7` n'envoie donc un retour qu'à un serveur qui annonce `1.7` ou
plus (`server_contract_version`) ; face à un serveur `1.6`, elle n'envoie
rien et le dit à l'opérateur. Une console `1.6` face à un serveur `1.7` ne
change pas : elle n'envoie pas de retour, et ses autres événements sont
stockés comme avant ; le passager peut toujours donner le sien depuis le
site.

**Retour arrière : ne pas redescendre Convex sous `1.7` tant qu'une console
`1.7` ou plus récente est en service.** La console décide d'envoyer d'après le dernier
heartbeat : pendant un intervalle de heartbeat, elle croirait encore parler à
un serveur `1.7`, et un retour envoyé à ce moment finirait dans
`training_events`.

**Séance de banc lestée (1.9).** Une console `1.8` face à un serveur `1.9`
ne reçoit jamais de lancement de banc : le poll ne l'offre qu'à une
console qui annonce 1.9, et le site le refuse à une machine dont le
heartbeat ne l'a pas annoncé ; si elle en recevait un, son analyseur
l'écarterait comme mal formé, sans rien armer. Ses lancements auto portent
`mode: "auto"`, qu'elle ignore. Une console `1.9` face à un serveur `1.8`
lit un lancement sans `mode` comme un lancement auto, comme avant. Le
manifeste d'une séance de banc lestée porte `ballast` : déposé à un Convex
`1.8`, il serait refusé (`.strict()`) ; d'où l'ordre, Convex d'abord.

**Registre des incidents (1.10).** Le poll porte `incidents_open_high` à
toute console, quelle que soit la version qu'elle annonce. Une console `1.8`
ou antérieure l'ignore : son pré-vol ne le juge pas, et seul le serveur la
protège, en refusant le lancement (`incident_open` au site) puis son départ
(409 `incident_open`, un code qu'elle ne connaît pas : elle n'arme pas et
n'envoie pas de fin). Une console `1.9` le lit déjà (ANH-142) et le juge
**bloquant aussi au banc** : face à un serveur `1.10`, un incident grave
ouvert lui refuse aussi une séance de banc, du côté sûr, jusqu'à sa mise à
jour. Entre le déploiement de Convex et celui de l'image du Pi, une seule
exception du tic au banc ferme donc le banc de cette console jusqu'à ce qu'un
admin Anheart close l'incident ([deploiement.md](deploiement.md#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles)). Une console `1.10` face à un serveur `1.9` ne reçoit pas le champ : le
contrôle reste orange « non annoncé », comme avant, tant qu'elle n'a jamais
lu de compte ; depuis ANH-149, une console qui en a lu un le garde,
redémarrage compris, et un compte non nul la tient fermée aux départs avec
une personne à bord.

**Défaut variateur (1.16).** Une console `1.15` ou antérieure ignore
`drive_interventions_due` : seul le serveur la protège, en refusant le
lancement (`drive_intervention_required` au site), en ne l'offrant plus au
poll, puis en refusant son départ (409 `drive_intervention_required`). Ce code lui est
inconnu : `_confirm_remote_start` de `src/cloud_sync.py` n'arme que sur
`Acked`, n'envoie pas de fin, et la phrase est la générique qui nomme le
code (le test `409-unknown-code` de `tests/test_cloud_sync.py` l'épingle).
Le serveur envoie ce code à toute console, comme `incident_open` en 1.10 et
`programme_changed` en 1.12. Une console `1.16` face à un serveur `1.15`
ne reçoit pas le champ, et reçoit `incident_open` pour un départ que le
défaut ferme. Une console `1.16` qui a déjà lu un compte non nul le garde,
redémarrage compris : ramener Convex sous `1.16` la laisse fermée aux
départs avec une personne à bord jusqu'à son retour en `1.16`, ou jusqu'au
retrait de son fichier sur place
([raspberry-pi.md](raspberry-pi.md#14-versions-et-compatibilité)).

**Catalogue signé (1.11).** Une console antérieure n'appelle jamais
`GET /api/machine/programmes` et envoie ses profils sans `catalogRevision` :
le serveur `1.11` les accepte comme avant, remplace `machine_profiles` et
efface `machines.programmeCatalog`, dont la fiche machine ne dit alors rien.
Une console `1.11` face à un serveur antérieur reçoit 404 de la route
(un 404 sans code, `RouteMissing`) : elle n'a rien reçu et garde ses
programmes, ceux de secours si elle n'a jamais reçu de catalogue ; ce
serveur lit `storeRev`, `programsEnabled` et `profiles` de son envoi et
ignore les trois champs nouveaux. Face à un serveur `1.11` sans clé de
signature, elle reçoit `not_configured`, avec le même effet. Rien ne
dépend de la mineure annoncée par l'autre côté.

**Lancement lié à la liste (1.12).** Une console antérieure n'envoie pas
`profilesDigest` : le serveur `1.12` efface celui de la machine, ses
lancements auto n'en portent aucun, et son départ sans empreinte les arme
comme avant ; elle ignore le champ du poll. Un lancement fait pendant qu'une
console `1.12` envoyait son empreinte, confirmé par une console redevenue
antérieure, est refusé `programme_changed` : du côté sûr, et seuls les
lancements faits avant ce retour le sont. Une console `1.12` refuse
elle-même tout lancement auto sans empreinte, ou d'une autre liste que la
sienne, même si le serveur l'accepte : face à un serveur antérieur, dont les
lancements n'en portent aucune, aucun lancement auto ne part, d'où l'ordre,
Convex d'abord. Un lancement fait avant le déploiement n'a pas d'empreinte :
une console `1.12` le refuse, et le serveur aussi (`programme_changed`).

La console de ce dépôt est en `1.12`. Elle connaît les codes de refus à
l'armement et demande le départ après confirmation de son opérateur, avant
d'armer ; elle n'arme que sur un 2xx de `training/start` et n'envoie pas de
fin sur un 409. Une console antérieure, qui arme avant de confirmer, s'arrête
aussitôt sur la rampe ordinaire. Une console `1.4`
face à un serveur `1.5` fait de même : son indicateur de liaison ne
reconnaît pas le code, et montre un instant une réponse inconnue. Face à un
serveur `1.4`, une console `1.5` ne reçoit jamais de 409 : rien ne change pour
elle.

Une console `1.5` face à un serveur `1.6` ignore les nouveaux champs du roster
(`src/roster.py`, `_rider`, lecture par `entry.get` des seuls champs connus).
Sur un 409 dont elle ne connaît pas le code, elle n'arme pas et n'envoie pas
de fin : `_confirm_remote_start` de `src/cloud_sync.py` n'arme que sur `Acked`.
La phrase est générique ; une console `1.6` nomme les trois nouveaux refus.

Une console `1.7` face à un serveur `1.8` retire l'offre au premier poll qui
ne la propose plus : elle ne répète donc presque jamais une confirmation
restée sans réponse ; si elle la répète dans les 90 s qui suivent le départ
daté par le serveur à la première confirmation, elle reçoit 200 et arme, ce
que le serveur avait déjà accepté ; au-delà, elle reçoit 400
`session_not_pending` et n'arme pas, comme avant. Une console `1.8` face à un
serveur `1.7` : la répétition reçoit 400 `session_not_pending`, un refus ;
elle n'arme pas, et l'offre est retirée au poll suivant, comme avant.

Une console `1.4` face à un serveur `1.3` : rien ne change
pour elle, il ne répond ni 429 ni 413. Une console `1.3` face à un serveur
`1.4` lit un 429 comme elle l'a toujours lu (réponse retenue, la même requête
refaite 15 s plus tard, rien d'abandonné), sans tenir compte de
`retryAfterMs` ; ses cadences et ses lots sont les mêmes, sauf le rattrapage
de télémétrie (un lot toutes les 2 s), que la réserve de deux lots et l'attente
de 15 s après un 429 ramènent sous la limite. Un 413 ne la touche pas : ses
lots sont sous les tailles.

`pi-1.0.0` (commit `80208a0`, contrat `1.1`) se comporte de même sur un 429.
Pour `training/local`, `training/telemetry` et `training/events`, elle garde
le curseur et refait la même requête après 15 s : rien n'est abandonné.
Pour `profiles`, la révision reste à envoyer et un nouvel essai attend 15 s.
Le heartbeat garde sa cadence de 10 s et `training/poll` celle de 3 s ; la
console ignore `retryAfterMs` et ne retient pas toute une route sur place.
Son rattrapage de télémétrie espace les lots de 2 s au moins, toutes séances
confondues, avec la même attente de 15 s après un 429. Ses lots habituels
(300 points ou 200 événements) restent sous les tailles. Si un lot reçoit
quand même un 413, le code `payload_too_large` lui est inconnu : elle refait
deux essais, espacés de 15 s, puis passe ce lot après le troisième refus.
Un 413 sur le heartbeat laisse partir le suivant à sa cadence habituelle.
Cette console ne dépose pas les fichiers : elle n'appelle ni
`records/upload-url` ni `records/commit`, ajoutées au contrat `1.2`.

Les versions de développement **d'avant ANH-129 lot 2** (`e2457b8`, dont le
parent sur `develop` est `3f50b00`) annonçaient déjà le contrat `1.1`, avec
`VERSION` à `pi-0.0.0-dev`, mais envoyaient la télémétrie de mémoire.
Leur `_flush` abandonne **tout lot refusé, 429 ou 413 compris** ; seule une
absence de réponse conserve le lot. Pendant une séance, elles envoient au
plus un lot toutes les 5 s. Après sa fin, elles envoient jusqu'à un lot de
300 points par séance finie à chaque étape du lien, prévue chaque seconde,
sans espacement commun aux séances. Si ce rattrapage dépasse la réserve et
le débit de deux lots toutes les 5 s, les lots refusés en 429 sont abandonnés :
le tableau de bord perd ces points. En revanche, un 429 sur `training/local`
laisse la déclaration à refaire après 15 s, sans identifiant de séance
acquitté ; sur `profiles`, la révision reste à envoyer, avec un nouvel essai
après 15 s. Cette perte de lots ne concerne aucune console publiée : aucun
tag `pi-*` n'est posé, et `pi-1.0.0`, préparée mais non publiée, inclut déjà
ANH-129 lot 2.

Une console `1.3` face à un serveur antérieur sans version dans
le heartbeat conserve les échanges mais affiche un contrat serveur inconnu.
Déployer Convex avant la console permet de maintenir une indication compatible.
Elle conserve les ajouts de `1.1` : elle envoie les événements,
dit l'âge de ses séances, et compte sur l'idempotence pour renvoyer sans
doublon. Face à un Convex resté en `1.0`, elle fonctionne, moins bien : la
route des événements lui répond 404, les événements restent dus sur son
disque (redemandés une fois par minute tant que la séance s'envoie, puis à
chaque démarrage de la console) ; un lot
qu'elle renvoie après une réponse perdue ou un redémarrage est stocké deux
fois ; et ses séances sont datées par elle, puisque ce Convex ne lit pas
`sessionAgeMs`. Rien n'est perdu ni bloqué. D'où l'ordre conseillé pour cette
mineure : Convex d'abord
([deploiement.md](deploiement.md#36-ce-que-demande-la-synchronisation-par-relecture-du-journal)).

### Matrice de compatibilité

| Version du Pi (`raspberry-pi/VERSION`) | Majeure de contrat | Version Convex minimale |
|---|---|---|
| `pi-0.0.0-dev` (développement, avant la première release) | 1 (contrat `1.1`) | `cloud-0.0.0-dev` (développement) : le code de la branche `develop` qui sert la majeure 1 |
| `pi-1.0.0` | 1 (contrat `1.1`) | `cloud-1.0.0`, première version préparée qui sert la majeure 1 |

Cette matrice est tenue à jour à chaque release (check-list de
[release.md](release.md)) : une ligne par version du Pi préparée pour une
release. Une version est **préparée** quand ses fichiers de version et son
changelog sont écrits, et **publiée** quand son tag est posé sur `main`, ce que
fait la pipeline de release ([release.md](release.md#la-pipeline-de-release)).
La première, `pi-1.0.0` avec `cloud-1.0.0`, a été fusionnée dans `main` le
10 octobre 2026 ; aucun tag n'était posé à cette date : elle est préparée, pas
publiée. La ligne de développement reste pour les consoles construites avant
elle.

Limites à connaître :

- Un Convex antérieur à ce contrat n'annonce pas sa version : un Pi de cette
  branche qui l'interroge n'arme donc **aucun lancement distant** (réponse sans
  version). C'est le cas tant que le nouveau code n'est pas déployé ; mettre
  les deux côtés à niveau relève du redéploiement (ticket ANH-82).
- La version logicielle attendue se renseigne dans `machine_registry`
  (ANH-147). Le serveur compare l'annoncée à l'attendue et au niveau de
  validation de la machine ; le refus d'installation OTA attend ANH-116.
- `medical_parameters_version` et `config_hash` sont acceptés dans le heartbeat.
  Depuis ANH-139, Convex stocke et compare la version médicale annoncée à la
  référence courante, puis l'affiche sur la fiche machine. Depuis ANH-141
  (contrat 1.15), `config_hash` est stocké dans `machines.configHash` et
  comparé à la révision de configuration en vigueur.
