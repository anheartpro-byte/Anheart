# Déploiement : Convex, site, simulation hébergée, Raspberry Pi

Ce document dit **où tourne quoi**, **comment on le déploie**, et **ce qui a été
réellement vérifié**. Il complète [convex.md](convex.md),
[tableau-de-bord.md](tableau-de-bord.md), [raspberry-pi.md](raspberry-pi.md) et
[framework-de-test.md](framework-de-test.md).

[Retour au sommaire](README.md) · termes : [glossaire](glossaire.md)

> **État réel au 2 octobre 2026.**
>
> - **Convex, développement** : le code de la branche `feat/pi-training-session`
>   est déployé sur le déploiement de développement et a été testé de bout en
>   bout avec une console de Pi en simulation (section 4).
> - **Convex, production** : **inchangé**. La production sert toujours la
>   version précédente. Le nouveau code n'y est pas.
> - **Site** : la production (branche `main`) est inchangée. Les nouvelles pages
>   ont été ouvertes dans un navigateur, en local, contre le Convex de
>   développement, le 2 octobre 2026 (section 5.4).
> - **Simulation hébergée** : en ligne sur Vercel (section 6).
> - **Raspberry Pi** : l'image Docker lance maintenant la console. Elle a été
>   construite et essayée **en simulation** dans un conteneur ARM64. Elle n'a
>   **jamais** tourné sur un vrai Pi, ni avec le vrai variateur, ni avec le vrai
>   BITalino (section 7). Depuis le 7 octobre 2026, un Pi s'installe par un
>   script et un service systemd lance l'image à l'allumage ; la CI exécute
>   cette installation en simulation ([pi-image.md](pi-image.md)).

> **Déploiements Vercel, 7 octobre 2026 (ANH-198).** Le dépôt contient
> maintenant de quoi ne plus rien déployer à chaque push, et deux boutons qui
> déploient à la demande ([section 5.1](#51-comment-il-se-déploie)). **Aucun
> des deux boutons n'a encore été lancé** : ils n'apparaissent dans GitHub
> qu'une fois leurs fichiers arrivés sur `main`, et ils échouent tant que les
> réglages de la [section 5.5](#55-réglages-à-faire-une-fois-à-la-main) ne
> sont pas faits.

> **Pipeline de release, 10 octobre 2026 (ANH-219).** Le dépôt contient un
> troisième bouton, « Release en production (main) », qui enchaîne toute une
> release : tests, CodeQL, tags, Convex, site et simulation, puis les machines
> ([release.md](release.md#la-pipeline-de-release)). **Il n'a jamais été
> lancé**, pas même à blanc : il n'apparaît dans GitHub qu'une fois son fichier
> arrivé sur `main`, et il refuse toute release réelle tant que les réglages de
> la [section 5.5](#55-réglages-à-faire-une-fois-à-la-main) ne sont pas faits.
> Convex en production est inchangé.

## Sommaire

1. [Les environnements](#1-les-environnements)
2. [Les clés et où elles sont rangées](#2-les-clés-et-où-elles-sont-rangées)
3. [Déployer Convex](#3-déployer-convex)
4. [Essai de bout en bout du 1er octobre 2026](#4-essai-de-bout-en-bout-du-1er-octobre-2026)
5. [Le site sur Vercel et en local](#5-le-site-sur-vercel-et-en-local)
6. [Le moteur de simulation hébergé](#6-le-moteur-de-simulation-hébergé)
7. [Le Raspberry Pi](#7-le-raspberry-pi)
8. [Reste à faire](#8-reste-à-faire)

---

## 1. Les environnements

| Brique | Développement | Production |
|---|---|---|
| Convex (équipe `anheartpro`, projet `anheart`) | `standing-jay-887` | `clean-giraffe-153` |
| URL des fonctions (site) | `https://standing-jay-887.convex.cloud` | `https://clean-giraffe-153.convex.cloud` |
| URL des routes machine (Pi) | `https://standing-jay-887.convex.site` | `https://clean-giraffe-153.convex.site` |
| Clerk (émetteur des jetons) | `https://major-macaw-92.clerk.accounts.dev` | `https://clerk.gauratechnologies.com` |
| Site (Vercel, projet `anheart`) | en local : `npm run dev` | `www.gauratechnologies.com`, `www.anheart.ai`, `anheart-wine.vercel.app` |
| Simulation hébergée (Vercel, projet `anheart-simulation`) | - | `https://anheart-simulation.vercel.app` |

Le compte Vercel est celui du client (`anheartpro`, offre Hobby, portée
« Anheart's projects »).

**Chaque déploiement Convex fait confiance à une seule instance Clerk** (variable
`CLERK_JWT_ISSUER_DOMAIN` du déploiement). Un site branché sur le Convex de
développement doit donc utiliser les clés Clerk de développement, et
inversement. Mélanger les deux donne un site où l'on se connecte mais où toutes
les requêtes Convex échouent.

---

## 2. Les clés et où elles sont rangées

Aucune clé n'est dans le dépôt. Tous les fichiers ci-dessous sont ignorés par git.
L'inventaire complet des secrets, qui y a accès et comment changer chacun sont
dans [secrets.md](secrets.md).

| Fichier | Clé | Rôle |
|---|---|---|
| `.env.local` (racine) | `CONVEX_DEPLOY_KEY` | Clé du déploiement de **développement**. La CLI Convex la lit toute seule : `npx convex ...` vise donc le développement par défaut. |
| `.env.local` | `CONVEX_DEPLOY_KEY_PROD` | Clé du déploiement de **production**. La CLI **ne lit pas** ce nom : une commande ne touche la production que si on la lui passe à la main (section 3.3). |
| `.env.local` | `CONVEX_DEPLOYMENT`, `NEXT_PUBLIC_CONVEX_URL` | Écrites par `npx convex dev`. Le site lit la seconde. |
| `.env.local` | `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clé publique de l'instance Clerk de développement. |
| `.env.local` | `CLERK_SECRET_KEY` | Clé secrète de l'instance Clerk de **développement** (`sk_test_...`). Sans elle le site ne démarre pas en local. |
| `.vercel-cli/` (racine) | connexion de la CLI Vercel | Connexion au compte du client, valable pour ce dépôt seulement : passer `--global-config .vercel-cli` à chaque commande `vercel`. |
| `/etc/anheart/anheart.env` (sur le Pi, lisible par root seul) | `MACHINE_API_KEY`, `CONVEX_URL` | La clé de la machine et l'hôte `.convex.site`. Écrit par `scripts/install.sh`, hors du dépôt ; sur un poste de développement, le même rôle est tenu par `raspberry-pi/.env`. |

Les variables du projet Vercel `anheart` (`NEXT_PUBLIC_CONVEX_URL`,
`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`,
`CLERK_JWT_ISSUER_DOMAIN`) ont **la même valeur** pour la production, les
préversions et le développement : ce sont les valeurs de production. Conséquence
en section 5.2.

Les deux boutons de déploiement lisent quatre secrets rangés dans les deux
environnements GitHub `production` et `preview` du dépôt, jamais dans un
fichier ni parmi les secrets du dépôt : `VERCEL_TOKEN`, `VERCEL_ORG_ID`,
`VERCEL_PROJECT_ID_SITE` et `VERCEL_PROJECT_ID_SIMULATION`
([section 5.5](#55-réglages-à-faire-une-fois-à-la-main)).

La pipeline de release lit un cinquième secret, rangé dans l'environnement
GitHub `production` seulement : `CONVEX_DEPLOY_KEY`, la clé du déploiement de
**production** de Convex. C'est la clé que `.env.local` garde sous le nom
`CONVEX_DEPLOY_KEY_PROD`, enregistrée là sous le nom que lit la CLI
([section 5.5, étape 2](#55-réglages-à-faire-une-fois-à-la-main)).

Une clé de déploiement Convex se génère dans le tableau de bord Convex : choisir
le déploiement (Development ou Production) dans le sélecteur du haut, puis
Settings, « URL & Deploy Key ». La clé « Preview » de la page de réglages **du
projet** ne donne accès à aucun déploiement existant.

---

## 3. Déployer Convex

### 3.1 Vers le développement

Depuis la racine du dépôt :

```sh
npx convex dev --once        # pousse convex/ vers standing-jay-887, puis s'arrête
```

La commande valide le schéma contre les données déjà présentes : si un document
existant ne respecte pas le nouveau schéma, le déploiement est refusé et rien ne
change. Le 1er octobre 2026 elle a ajouté sept index (`machine_profiles`,
`machine_user_permissions`, `sessions.by_machine_and_local_ref`,
`training_telemetry`) sans rien refuser.

`npm run dev` fait la même chose en continu, à côté de `next dev`.

Depuis le multi-organisation (ANH-114), un déploiement qui contient déjà des
données doit recevoir **une fois** la migration, juste après le code :

```sh
npx convex run migrations/multiOrganization:attachExistingRowsToAnheart '{}'
```

Cette procédure reste à exécuter et vérifier en production (ANH-82).

**Entre le déploiement du code et la fin de la migration**, aucune ligne n'a
encore d'organisation. Pendant cet intervalle :

- tout appel du tableau de bord qui dépend d'une organisation est **refusé,
  pour tout le monde, admin compris** (« Your account does not belong to an
  organization ») : listes, détails, lancement, et aussi **la demande d'arrêt à
  distance d'une séance en cours**. L'arrêt à la console de la machine n'est
  pas concerné ;
- la liste des pratiquants servie à la machine (`/api/machine/roster`) est
  **vide** ;
- une séance démarrée à la console est enregistrée **sans son pratiquant**, et
  la migration ne le rétablit pas ensuite ;
- les autres routes machine (heartbeat, télémétrie, statut, fin de séance)
  répondent comme avant.

**Consigne : déployer quand aucune séance n'est en cours, et lancer la
migration aussitôt.** Procédure complète, variable `ANHEART_ORG_ID` et
réglages Clerk : [convex.md](convex.md#activer-le-multi-organisation).
Le webhook du miroir se configure ensuite par environnement, avec son propre
secret et une livraison signée vérifiée : [procédure Clerk](convex.md#webhook-clerk-vers-le-miroir).

Depuis les clés multiples (ANH-165), une machine ne s'authentifie que par une
ligne de la table `machine_api_keys` (ANH-238). La migration qui y déplaçait
la clé unique de chaque machine, et écartait les valeurs réversibles, a tourné
sur les deux déploiements les 28 et 29 octobre 2026 ; en production, la seule
machine portait une valeur réversible, écartée : elle a besoin d'une nouvelle
clé ([secrets.md, 3.1](secrets.md#31-clé-de-la-machine)). La migration a
ensuite quitté le code avec les anciens champs
([convex.md](convex.md#migration-des-clés-machine-anh-165)) : avant de
pousser ce schéma, le contrôle de la
[section 3.7](#37-contrôler-les-champs-retirés-des-machines).

Le catalogue de programmes signé (ANH-138, contrat 1.11) ne part vers les
consoles qu'une fois la variable `ANHEART_CATALOG_SIGNING_KEY` posée sur le
déploiement. **Publier les programmes avant de la poser** : le catalogue
signé remplace alors les programmes de chaque console. Tant que rien n'est
publié, une console garde ses programmes de secours ; un catalogue dont
tout a été retiré la laisse sans programme. Procédure de la clé :
[secrets.md, 3.4](secrets.md#34-clés-de-signature).

**Carnet de bord (ANH-149), étape obligatoire juste après le déploiement
de Convex.** Les défauts variateur enregistrés avant ANH-149 ne portent pas
encore leur marque `interventionDue`. Le serveur les juge lui même tant qu'ils
ne la portent pas, donc la règle est juste sans le rattrapage ; mais d'ici là
chaque lancement, chaque poll, chaque départ et chaque passage de la tâche des
lancements en attente relit tous les anciens défauts variateur de la machine,
et une machine qui en a des milliers peut atteindre la limite de lecture de
Convex. Le rattrapage leur pose la marque une fois pour toutes :

```bash
npx convex run machineLogbook:backfillInterventionDue '{}'
```

À relancer après tout changement de `contracts/drive-faults.json`
([convex.md](convex.md#machine_logbook--carnet-de-bord-des-machines-anh-149)).

**Effet du déploiement.** Toute machine qui a un défaut variateur `manual_reset_only` enregistré avant ANH-149, même clos, a ses lancements automatiques fermés dès ce déploiement, jusqu'à ce qu'un admin Anheart écrive dans le carnet une intervention qui le nomme : aucune intervention ne peut dater d'avant le carnet. Une fois l'image du Pi 1.16 installée, sa console refuse aussi tout départ avec une personne à bord, séance manuelle occupée comprise, jusqu'à cette intervention. Une séance de banc reste possible.

### 3.2 Vérifier un déploiement sans navigateur

```sh
npx convex function-spec > /tmp/spec.json   # la liste des fonctions déployées
npx convex data machines                    # lire une table
npx convex env list                         # les variables du déploiement
```

Pour appeler une fonction publique **au nom d'un compte**, la CLI accepte une
identité. `subject` est le `clerkId` du compte (colonne `clerkId` de la table
`users`) :

```sh
npx convex run training:listLaunchableMachines '{}' \
  --identity '{"subject":"user_xxx","issuer":"https://major-macaw-92.clerk.accounts.dev"}'
```

C'est ce qui a servi à l'essai de la section 4. Cela ne marche qu'avec une clé de
déploiement : ce n'est pas un contournement de l'authentification du site.

### 3.3 Vers la production

**Pas encore fait par la pipeline.** La production a été déployée à la main
depuis `develop` les 29 et 30 octobre 2026 (chemin « B »,
[passation](handoff.md), section 6). La production est en service : le
déploiement se décide, il ne se lance pas par habitude.

**La voie normale est l'étape 4 de la pipeline de release**
([release.md](release.md#la-pipeline-de-release)). Elle lance la même commande,
`npx convex deploy`, avec la clé de l'environnement GitHub `production`, sur le
commit de `main` qu'elle vient de tester et de taguer. Avant, elle refuse une
clé qui ne vise pas `clean-giraffe-153` (elle compare ce que la clé dit de sa
cible, sans jamais afficher la clé). Après, elle vérifie sans navigateur que le
nouveau backend répond : le déploiement doit répondre la version du commit
(`softwareReleases:deployedCloudVersion`), et la route
`/api/machine/training/poll`, appelée sans clé, doit refuser comme le contrat
le dit (401, code `unauthorized`), ce que l'ancien backend ne fait pas. Elle
déploie ensuite le site, par les jobs du bouton de production
([§5.1](#51-comment-il-se-déploie)).

La commande à la main reste la voie de secours :

```sh
CONVEX_DEPLOY_KEY="$(grep '^CONVEX_DEPLOY_KEY_PROD=' .env.local | cut -d= -f2-)" npx convex deploy
```

**Ce que la pipeline ne fait pas.** Elle déploie le code, et rien d'autre. Pour
le premier déploiement en production, tout ce qui suit reste à faire à la main,
par la personne qui en répond (ANH-82) :

| Quand | Quoi |
|---|---|
| Avant de lancer la pipeline pour de bon | Le modèle de jeton Clerk de production émet `email` et `email_verified` ([convex.md](convex.md#activer-le-multi-organisation), partie B) : sans eux, la liaison d'une fiche patient est refusée pour tout le monde. Les contrôles de données des points 1 et 7 ci-dessous. |
| Entre l'étape 3 (les tags sont posés) et l'approbation de l'étape 4 (Convex) | Pour le premier déploiement d'un Convex qui exige le contrat, mettre les consoles en service à jour depuis le commit qui vient d'être tagué, puis approuver Convex ([§3.4](#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles)). |
| Juste après l'étape 4, pendant que la pipeline attend l'approbation du site | Les migrations des points 4 et 6, puis le premier admin (point 5). La migration multi-organisation d'abord : tant qu'elle n'a pas tourné, le tableau de bord refuse tout. |
| Après la pipeline | L'enregistrement des versions dans Convex ([release.md, section 6](release.md#6-enregistrer-la-version-dans-convex)), et la régénération des clés des machines ([convex.md](convex.md#migration-des-credentials-avec-anh-82--opération-à-réaliser)). Les tables de l'ancien composant e-mail `resend` (monté par ANH-90, retiré par ANH-237) : si le déploiement l'avait monté, `convex deploy` le démonte (« Unmounted component resend ») sans supprimer ses tables, et rien dans le code ne les retire ; les supprimer à la main dans le tableau de bord Convex, une fois le démontage constaté. Elles n'ont jamais reçu d'e-mail ni de clé, aucune clé n'ayant été posée ([convex.md](convex.md#envoi-de-mails-anh-90-anh-237)). |

Avant de le lancer, par la pipeline ou à la main :

1. Le nouveau schéma n'ajoute que des tables et des champs facultatifs, rend
   `sessions.userId` facultatif et ne déclare plus `machines.config`
   (ANH-211), ni `machines.apiKey` et `machines.apiKeySelector` (ANH-238).
   `convex deploy` refuse le tout s'il trouve un document non
   conforme, sans rien modifier : faire d'abord le contrôle en lecture seule
   de la [section 3.7](#37-contrôler-les-champs-retirés-des-machines).
2. Le site de production (branche `main`) appelle l'ancienne API, et **elle
   n'est plus entièrement là**. Le retrait de l'ancien mode d'enregistrement
   ECG a supprimé trois mutations du module `sessions` (création, fin et
   annulation d'une séance d'enregistrement), et `machines.createMachine` /
   `updateMachine` refusent maintenant l'argument `config` que l'ancien site
   envoie. Tant que l'ancien site tourne contre le nouveau Convex, son bouton
   « Nouvelle session », la fin d'un enregistrement, et la création ou la
   modification d'une machine échouent. **La page d'une machine et sa fenêtre
   de modification échouent aussi**, dès le déploiement de Convex et avant
   toute migration : l'ancien site y affiche les réglages de l'enregistreur
   (`machine.config`), que `machines.getMachine` ne renvoie plus. La liste des
   machines, elle, s'affiche, avec sa fenêtre de création (qui échoue à
   l'envoi, comme dit plus haut). Les autres fonctions gardent leur nom et
   leurs arguments ; `sessions.listSessions` renvoie deux champs de plus
   (`kind`, `origin`).
3. Fusionner dans `main` ne déploie plus le site : il se déploie par la
   pipeline de release, ou seul par le bouton « Déployer en production (main) »
   ([§5.1](#51-comment-il-se-déploie)).
   Ordre : fusionner dans `main` ; puis, dans une même fenêtre et quand aucune
   séance n'est en cours, Convex d'abord et le site **aussitôt après**, à cause
   du point 2. La pipeline tient cet ordre elle-même (étape 4, puis étape 5),
   mais elle attend une approbation entre les deux : approuver le site
   aussitôt. Dans l'autre ordre, le nouveau site ne trouve
   pas l'heure du serveur (`serverNow`) dans les réponses de l'ancien Convex :
   il affiche toutes les machines « Hors ligne » et toutes les données périmées
   jusqu'au déploiement de Convex
   ([tableau-de-bord.md §6](tableau-de-bord.md#fraîcheur-recalculée-à-lhorloge)).
   Ce changement n'ajoute ni table, ni champ, ni index, ni migration. Une
   exception tant que `main` n'a pas reçu `vercel.json` : un push sur `main`
   qui n'apporte pas ce fichier déploie encore le site de production tout seul
   ([§5.1](#avant-et-après-larrivée-sur-main)).
4. Exécuter la mutation de migration du retrait de l'ancien mode ECG
   (voir [convex.md](convex.md#migration-du-retrait-de-lancien-mode-ecg)).
5. Créer le premier admin et la machine (voir [convex.md](convex.md#8-déployer)).
6. Déployer quand aucune séance n'est en cours, et lancer la migration
   multi-organisation aussitôt après : entre les deux, le tableau de bord
   refuse tout, y compris une demande d'arrêt à distance (voir
   [§3.1](#31-vers-le-développement)). Suivre ensuite la
   [procédure d'activation](convex.md#activer-le-multi-organisation).
   `users.getCurrentUser` renvoie deux informations de plus (`organization`, et
   le rôle `org_admin`) : à vérifier sur une préversion du site, comme le
   point 2.
7. Vérifier la physiologie déjà enregistrée, par la requête en lecture seule
   de la [section 3.5](#35-vérifier-la-physiologie-déjà-enregistrée) : le
   schéma accepte tout nombre, `convex deploy` ne signale donc pas une FC max
   ou une année de naissance qui ne serait pas un entier.

### 3.4 Ordre de mise à jour entre Convex et les consoles

Le contrat entre une console et Convex est versionné, en `majeure.mineure`
([convex.md](convex.md#11-versions-et-compatibilité)). **L'ordre dépend du
contrat déjà servi par Convex et de celui de la release.** La
[section 3.6](#36-ce-que-demande-la-synchronisation-par-relecture-du-journal)
l'applique à sa mineure :

| Ce que la release change, par rapport à ce qui est en service | Ordre | Pourquoi |
|---|---|---|
| Premier déploiement d'un Convex qui exige le contrat : le Convex en service est **antérieur au contrat**, ne lit pas l'en-tête et n'annonce aucune version | **Les consoles d'abord, Convex ensuite.** | Dans ce cas seulement, une console à jour fonctionne avec l'ancien Convex, au lancement distant près ; une console en retard est refusée (426) par le nouveau (tableau suivant). |
| La **majeure** change entre **deux majeures versionnées** : le Convex en service sert déjà le contrat | **Une release dont Convex sert les deux majeures d'abord, puis les consoles, puis une release qui retire l'ancienne majeure quand plus aucune console en service ne la parle.** | Le Convex en service répond 426 à une console qui annonce une majeure qu'il ne sert pas : les consoles d'abord seraient coupées. Un Convex qui ne sert que la nouvelle majeure répond 426 aux consoles encore sur l'ancienne : Convex d'abord les couperait. La release de transition doit donc lister les deux majeures dans `SUPPORTED_MAJORS`, comme le code le prévoit (aucune release ne l'a encore fait), et se déploie dans l'ordre de la pipeline, Convex d'abord. |
| Une **mineure** du contrat, ou rien du contrat | **Convex d'abord, les consoles ensuite.** | Dans une même majeure les deux ordres sont sans danger : chaque côté ne s'appuie que sur ce que toutes ses mineures fournissent. Convex d'abord est l'ordre qui ne laisse rien derrière lui : une console plus récente que son serveur garde sur son disque ce qu'il ne sait pas encore recevoir ([section 3.6](#36-ce-que-demande-la-synchronisation-par-relecture-du-journal)). |

Rien du contrat ne change non plus quand seul le contenu d'un fichier déposé
s'enrichit, comme les compteurs de zone d'ANH-234 : Convex d'abord, sans quoi
le dépôt d'une console à jour est refusé
([convex.md](convex.md#compteurs-de-zone-et-ordre-de-déploiement-anh-234)).

Dans les trois cas, **jamais pendant une séance**. Une release qui change la
majeure sans servir les deux coupe les consoles de l'autre majeure, quel que
soit l'ordre.

**Pendant la transition entre deux majeures versionnées.** Servir les deux
majeures évite le refus 426 de leurs requêtes, mais le poll et le heartbeat annoncent
`server_contract_version: CONTRACT_VERSION`, la version propre du serveur,
pas celle de la console : c'est le `CONTRACT_VERSION` du commit de la release
de transition. Une console d'une autre majeure **n'arme aucun lancement distant**.
Si le poll contient un lancement qu'elle peut lire, elle le refuse et envoie
sa fin à `/api/machine/training/end`, avec `failed: true` et la raison
« refusee par la machine : serveur incompatible (contrat … vs …) ».
À réception, le lancement passe en échec sur le tableau de bord, avec cette
raison. La console affiche « serveur incompatible (contrat … vs …) » dans sa
liste d'événements et le rappelle tant que l'incompatibilité persiste.
L'arrêt traverse toutes les versions : la route de statut
répond quelle que soit la majeure, et la console arrête sa séance sur
`stopRequested: true` ou `active: false`.

**Ce que fait la pipeline de release.** La pipeline de release
([release.md](release.md#la-pipeline-de-release)) déploie Convex (étape 4) avant
toute console, et ne met aucune console à jour : son étape 6 dit seulement
comment le faire à la main ([section 7.6](#76-arrêter-mettre-à-jour)). C'est
l'ordre des deuxième et troisième cas, avec un Convex qui sert les deux
majeures dans le deuxième. Elle ne sait pas dans quel cas se trouve une release :
elle rappelle la règle en haut de son exécution, avant toute approbation, et
la personne qui approuve le déploiement de Convex en répond. Pour une release
du premier cas, mettre les consoles à jour à la main
entre l'étape 3 (les tags sont posés) et l'approbation de l'étape 4 (Convex),
depuis le commit qui vient d'être tagué, puis approuver Convex.

**Quand les deux côtés n'ont pas la même majeure.** Il faut distinguer un
Convex antérieur au contrat d'un Convex qui sert déjà une majeure versionnée.

| Situation | Effet |
|---|---|
| Console à jour, Convex antérieur au contrat | Heartbeat, programmes, séances lancées à la machine, télémétrie et fins de séance fonctionnent. Un arrêt venu du tableau de bord aussi : demande d'arrêt, ou séance que le serveur ne tient plus pour active. Le **lancement distant** est perdu : la console le refuse, parce que la réponse du poll n'annonce pas de version. La fiche machine n'affiche pas les versions, que cet ancien Convex ne stocke pas. |
| Console antérieure au contrat (elle n'envoie pas l'en-tête), Convex à jour | Convex répond 426 à toutes ses requêtes, sauf celle qui porte la demande d'arrêt. La machine est **affichée hors ligne**, ses programmes ne sont plus synchronisés, sa télémétrie et ses fins de séance sont **refusées**, et aucun lancement distant ne lui parvient. Un arrêt venu du tableau de bord lui parvient encore. |
| Console de la nouvelle majeure, Convex qui ne sert que l'ancienne majeure versionnée | Convex répond 426, sauf sur la route de statut qui porte l'arrêt. Mettre cette console à jour d'abord la coupe donc du Convex en service. |
| Console de l'ancienne majeure versionnée, Convex qui ne sert que la nouvelle majeure | Même refus 426, sauf sur la route de statut qui porte l'arrêt. Déployer ce Convex d'abord coupe donc les consoles encore sur l'ancienne majeure. |

D'où l'ordre du premier cas :

1. **Les consoles d'abord.** Une console à jour fonctionne avec le Convex
   antérieur au contrat, au lancement distant près.
2. **Convex ensuite**, quand toutes les consoles sont à jour.
3. **Jamais pendant une séance.** Une séance en cours au moment où Convex cesse
   de servir la majeure de la console continue sous le seul superviseur local
   et s'arrête normalement à la console. Sa télémétrie, ses événements et sa
   fin, refusés, ne sont plus abandonnés : ils restent sur le disque de la
   console, qui les envoie quand les deux côtés partagent de nouveau une
   majeure (après sa propre mise à jour, donc son redémarrage, si c'est elle
   qui était en retard). D'ici là la séance reste `active` dans Convex ; avec
   le Convex de ce dépôt, elle y passe « interrompue, fin inconnue » au bout
   de 10 min, ses heartbeats étant refusés eux aussi, sans que la console soit
   priée de l'arrêter ([convex.md](convex.md#7-tâche-planifiée)).

`scripts/pi/preflight.sh` dit dans quelle situation se trouve une console avant
de la démarrer ([section 7.5](#75-vérifier-puis-démarrer)).

**Le registre des incidents (contrat 1.10, ANH-145) : le banc entre Convex et
l'image du Pi.** Dès que Convex 1.10 est en service, son poll annonce aux
consoles le nombre d'incidents graves ouverts de leur machine
(`incidents_open_high`). Une console 1.9 (ANH-142) le lit déjà, et le juge
**bloquant aussi au banc** ; une console 1.10 ne le juge bloquant qu'avec une
personne à bord. Entre le déploiement de Convex 1.10 et celui de l'image du
Pi 1.10, **un seul incident grave suffit donc à fermer le banc** d'une console
1.9 : une exception du tic, un arrêt `GO_SILENT` ou une fin `safety_verdict`
dont le verdict n'a pas été reçu, même sans personne à bord, et jusqu'à ce
qu'un admin Anheart le close sur la page Incidents, avec sa cause et son
action. Pour qui déploie : mettre l'image du Pi à jour aussitôt après Convex,
ou prévoir qu'un admin Anheart soit là pour clore un incident pendant cet
intervalle. Le côté sûr reste celui-ci : rien ne tourne de plus que prévu.

### 3.5 Vérifier la physiologie déjà enregistrée

`training.setUserPhysiology` n'enregistre une FC max ou une année de naissance
que si c'est un **entier fini**, et toute lecture d'un compte applique la même
règle ([convex.md §4](convex.md#4-fonctions-de-trainingts), « Valeur utilisable »).
Le schéma, lui, déclare ces deux champs comme des nombres, sans plus : un
déploiement ne dit rien d'une valeur enregistrée avant ce contrôle.

**Quand.** Sur tout déploiement qui a déjà servi les fonctions d'entraînement
(aujourd'hui celui de développement), avant d'y pousser ce code ou juste
après. Le schéma de la branche `main` n'a ni `hrMax` ni `birthYear` : une
production encore sur ce schéma ne devrait rien renvoyer, ce qui reste à
constater par la requête, pas à supposer.

**Comment.** La requête ci-dessous ne fait que lire : une query Convex n'a
aucun moyen d'écrire. Dans le tableau de bord Convex du déploiement, page
**Data**, menu `⋮`, **Custom query** (« Custom test query »), coller :

```js
import { query } from "convex:/_system/repl/wrappers.js";

export default query({
  handler: async (ctx) => {
    // Absent, or a finite whole number: nothing to report.
    const usable = (value) => value === undefined || Number.isInteger(value);
    const riders = (await ctx.db.query("users").collect())
      .filter((user) => !usable(user.hrMax) || !usable(user.birthYear))
      .map((user) => ({
        _id: user._id,
        hrMax: String(user.hrMax),
        birthYear: String(user.birthYear),
      }));
    const pending = [];
    for (const machine of await ctx.db.query("machines").collect()) {
      const waiting = await ctx.db
        .query("sessions")
        .withIndex("by_machine_and_status", (q) =>
          q.eq("machineId", machine._id).eq("status", "pending"),
        )
        .collect();
      for (const session of waiting) {
        if (!usable(session.subjectHrMax) || !usable(session.subjectAge)) {
          pending.push({
            _id: session._id,
            machineId: session.machineId,
            subjectHrMax: String(session.subjectHrMax),
            subjectAge: String(session.subjectAge),
          });
        }
      }
    }
    return { riders, pending };
  },
});
```

Elle renvoie des identifiants et les valeurs en cause, écrites en texte (une
valeur absente se lit `undefined`), sans nom ni adresse.

**Résultat attendu** : `{ riders: [], pending: [] }`.

| Ce qui est renvoyé | Ce que cela veut dire | Quoi faire |
|---|---|---|
| Une ligne dans `riders` | Un compte dont la FC max ou l'année de naissance enregistrée n'est pas un entier fini. Avec ce code, la valeur compte comme non renseignée : tout lancement auto pour ce pratiquant est refusé (« … must be set by a manager before an auto session »), la fenêtre de lancement le bloque, et la carte **Physiologie** marque le champ. | Un gestionnaire ou un admin ressaisit la valeur sur la carte **Physiologie** du compte ([tableau-de-bord.md §5.1](tableau-de-bord.md#51-régler-la-fc-max-et-lannée-de-naissance)), ou vide le champ. Relancer la requête. |
| Une ligne dans `pending` | Une séance en attente dont la FC max ou l'âge copié au lancement n'est pas un entier fini. Elle date d'avant ce contrôle : aucun lancement ne peut plus en créer. | L'annuler depuis le site (`training.requestStop` sur une séance en attente l'annule), corriger le compte du pratiquant, puis relancer. |

Cette requête n'a été exécutée sur aucun déploiement. Sa logique a été
exercée en mémoire, sur des données de test.

### 3.6 Ce que demande la synchronisation par relecture du journal

Le contrat machine passe de `1.0` à `1.1`
([convex.md](convex.md#ce-que-chaque-mineure-ajoute)). Rien de ce qui suit n'a
été poussé sur un déploiement : tout a été vérifié en mémoire, avec
`convex-test`.

**Ce que le schéma gagne, et rien d'autre.**

| Ajout | Effet sur les données déjà là |
|---|---|
| Table `training_events`, index `by_session_and_seq` et `by_organization` | Aucun : la table est neuve. |
| Champ facultatif `sessions.machineStartedAt` | Aucun : les séances existantes ne l'ont pas, et le schéma l'accepte. Une séance sans ce champ est lue comme avant : ses dates sont servies telles que la machine les a écrites. |

Aucun champ existant ne change de type, aucun index n'est ajouté à une table
existante (`training_telemetry.by_session_and_t` existait déjà), aucune
migration n'est à lancer pour ce changement. `convex deploy` valide le schéma
contre les données présentes et refuse le tout sans rien modifier s'il trouve
un document non conforme.

**Ce qui change pour ce qui est déjà stocké.**

- `storeTelemetry` n'écrit plus deux fois le même point. Les doublons déjà
  présents (un lot renvoyé sous l'ancien code) **restent** : rien ne les
  retire, et un point présent deux fois est simplement compté déjà reçu s'il
  est envoyé de nouveau.
- Les dates des séances existantes ne bougent pas, et celles des séances
  créées après le déploiement par une console d'une version antérieure non
  plus : elles sont datées comme avant. Le serveur ne date lui-même une
  séance, et ne borne ses points, que si la machine dit l'âge de sa séance,
  ce que fait la console de ce dépôt
  ([convex.md, Deux horloges](convex.md#deux-horloges)).
- La table `training_events` est dans la liste de la migration
  multi-organisation (`MACHINE_TABLES`) : des événements reçus avant cette
  migration suivent l'organisation de leur machine quand elle tourne.

**Ordre : Convex d'abord, comme pour toute mineure**
([section 3.4](#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles)). Le
contrat passe de `1.0` à `1.1` : la majeure ne change pas, les deux ordres sont
sans danger, et le tableau dit ce que chacun laisse. C'est l'ordre que tient la
pipeline de release, qui déploie Convex avant toute console.

| Situation | Effet |
|---|---|
| Console antérieure, Convex `1.1` | Rien ne change pour elle : même corps, mêmes statuts, des champs de plus dans des réponses qu'elle ne lit pas, les mêmes dates stockées et servies, le même verdict de fraîcheur. Seule différence : un lot qu'elle renvoie n'est plus stocké deux fois. |
| Console de ce dépôt, Convex `1.1` | Le fonctionnement prévu : rien de perdu ni de doublé après une coupure ou un redémarrage, séances datées par le serveur. |
| Console de ce dépôt, Convex resté au contrat `1.0` | Elle fonctionne. Les événements restent dus sur son disque (la route répond 404) et partent une fois Convex déployé : dans la minute pour une séance en cours, **au démarrage suivant de la console** pour une séance déjà finie. Un lot renvoyé après une réponse perdue ou un redémarrage est **stocké deux fois**, et ces doublons restent. Les séances sont datées par la console : une machine à l'heure fausse apparaît à sa date. |

**Sur une console qui a déjà des enregistrements.** Les enregistrements faits
avant cette version n'ont pas de curseur : ils ne sont **pas** envoyés, ni au
premier démarrage ni plus tard, et restent sur le disque tels quels. À son
premier démarrage, la console en écrit la liste une fois, dans
`.sync-baseline.json` à côté des enregistrements, et dit dans sa liste
d'événements combien elle en met de côté (`liste des enregistrements
anterieurs a la synchronisation etablie : N enregistrement(s) ...`) : c'est
attendu. Aucun geste n'est demandé.
Les fichiers `<nom du dossier>.sync.json` qui apparaissent ensuite à côté des
dossiers d'enregistrement sont les curseurs de la synchronisation
([raspberry-pi.md §8.1](raspberry-pi.md#81-ce-qui-est-envoyé-vient-du-disque)) :
supprimer ou abîmer un curseur fait seulement **renvoyer** l'enregistrement
depuis son début, au démarrage suivant ; le serveur ne stocke qu'une fois ce
qu'il a déjà. Ne pas supprimer `.sync-baseline.json` sans le vouloir : la
liste serait refaite de tout ce qui n'a pas de curseur, et un enregistrement
qui attendait d'être envoyé ne le serait plus (la console le dit, avec le
nombre). Un enregistrement fait plus tard sans clé configurée est envoyé dès
qu'une clé l'est de nouveau, et aucun réglage ne l'empêche (décision du chef
de projet du 14 octobre 2026 ; seul levier, manuel :
[raspberry-pi.md §8.4](raspberry-pi.md#84-après-un-redémarrage-de-la-console)).

**Avec le site.** `getSessionTelemetry` et `getTrainingSession` gardent leurs
arguments et la forme de leurs réponses : le site n'a rien à changer.

### 3.7 Contrôler les champs retirés des machines

Le schéma ne déclare plus `machines.config`, les réglages de l'ancien
enregistreur ECG (ANH-211), ni `machines.apiKey` et `machines.apiKeySelector`,
la clé unique d'une machine d'avant ANH-165, avec leurs index `by_api_key` et
`by_apiKeySelector` (ANH-238) : une machine ne s'authentifie plus que par une
ligne de `machine_api_keys`. Les deux migrations qui vidaient ces champs,
`migrations/retireLegacyRecording:removeMachineConfig` et
`migrations/machineApiKeys:moveMachineKeysToTable`, ont tourné sur le
développement et sur la production les 28 et 29 octobre 2026
([passation](handoff.md), section 6), puis ont quitté le code avec les champs.

**Quand.** Sur chaque déploiement, avant d'y pousser ce schéma pour la
première fois (`npx convex dev --once` ou `npx convex deploy`). Le
développement a été contrôlé le 13 novembre 2026 : 5 machines, aucune ne
porte l'un des trois champs. La production reste à contrôler, au moment de son
déploiement.

**Comment.** La requête ne fait que lire : une query Convex n'a aucun moyen
d'écrire. Dans le tableau de bord Convex du déploiement, page **Data**, menu
`⋮`, **Custom query** (« Custom test query »), coller :

```js
import { query } from "convex:/_system/repl/wrappers.js";

export default query({
  handler: async (ctx) => {
    const machines = await ctx.db.query("machines").collect();
    const carrying = (field) =>
      machines.filter((machine) => machine[field] !== undefined).length;
    return {
      machines: machines.length,
      config: carrying("config"),
      apiKey: carrying("apiKey"),
      apiKeySelector: carrying("apiKeySelector"),
    };
  },
});
```

Elle ne renvoie que des nombres, jamais une clé ni un vérificateur.

**Résultat attendu** : `config`, `apiKey` et `apiKeySelector` valent `0` ;
`machines` est le nombre de machines, supprimées comprises.

**Sinon, ne pas déployer.** Convex refuse un schéma que des documents
existants ne respectent pas : le déploiement échouerait sans rien modifier, et
le code en service resterait en place. Relancer d'abord sur ce déploiement la
migration du champ en cause. Elle n'est plus dans ce code, mais dans celui
qu'il sert encore (la production sert depuis le 29 octobre 2026 un code qui
contient les deux, comme tout commit de `develop` d'avant la fusion de la
PR #140) :

```bash
npx convex run migrations/retireLegacyRecording:removeMachineConfig  # config
npx convex run migrations/machineApiKeys:moveMachineKeysToTable      # apiKey, apiKeySelector
```

chacune précédée de la clé du déploiement visé, lue comme le dit
[convex.md](convex.md#migration-du-retrait-de-lancien-mode-ecg) (l'option
`--prod` est ignorée dans ce dépôt). Puis relancer la requête. Un déploiement
dont le code n'a pas ces fonctions reçoit d'abord le dernier commit de
`develop` d'avant la fusion de la PR #140, puis les migrations, puis ce code.

Si `apiKey` ou `apiKeySelector` reste non nul après `moveMachineKeysToTable`,
la migration a compté un conflit (`selectorConflicts`) : le sélecteur est déjà
celui d'une ligne de `machine_api_keys` d'une autre machine, la table seule en
décide, et la valeur restée sur la machine n'ouvre rien. Après la sauvegarde,
effacer ces deux champs de ce document à la main (page **Data**, table
`machines`), puis relancer la requête.

---

## 4. Essai de bout en bout du 1er octobre 2026

Conditions : Convex de développement (`standing-jay-887`), une console de Pi en
**simulation complète** sur un Mac (`MOTOR_BACKEND=sim`, `ECG_SOURCE=sim`,
caméra simulée « capsule occupée »), reliée par une vraie clé machine. Les
fonctions du site ont été appelées par la CLI au nom d'un compte admin
(section 3.2). **Aucun matériel, aucune personne, aucun navigateur.**

Données créées pour l'essai, laissées dans la base de développement : la machine
« Banc de test (simulation) », le patient « Pratiquant Test »
(`pratiquant.test@example.com`, FC max 180, né en 1990, droit de lancement sur
cette machine), et quatre séances. La séance du 2 octobre (section 5.4) y a
ajouté trois comptes de démonstration et quatre séances.

| # | Ce qui a été fait | Résultat |
|---|---|---|
| 1 | La console démarre avec `CONVEX_URL` et la clé | Heartbeat accepté ; la machine passe `online` ; `machines.live` rempli (`runMode: repos`). |
| 2 | Synchronisation des programmes | « 30 min » et « 45 min » arrivent dans `machine_profiles`. Avec des paliers cardiaques différents de ceux des programmes (165/175 au lieu de 148/158), la console n'envoie **aucun** programme : c'est le comportement voulu. |
| 3 | Séance **manuelle** à la console, cible 5 tr/min de sortie | Séance créée dans Convex (`kind: manual`, `origin: local`, sans pratiquant) ; machine `in_session` ; télémétrie à 1 Hz ; après STOP : `completed`, raison `operator_stop: fin du test manuel`. |
| 4 | Manuel déclaré « banc » alors que la caméra simulée voit quelqu'un | Refusé par la console : « une personne est vue dans la capsule alors que BANC est déclaré ». Rien n'est créé dans Convex. |
| 5 | `launchAutoSession` sans physiologie | Refusé : « The rider's max heart rate (or birth year) must be set by a manager before an auto session ». |
| 6 | FC max 150 pour une zone haute de 138 | Refusé : « Zone up to 138 bpm exceeds 90% of this rider's max heart rate (150 bpm → ceiling 135 bpm) ». |
| 7 | FC max 300 | Refusé : « Max heart rate must be within 100-220 bpm ». |
| 8 | Pratiquant né en 2012 | Refusé : « Rider is 13: auto sessions require at least 18 years ». |
| 9 | Programme inconnu | Refusé : « This programme is not on the machine ». |
| 10 | **Lancement AUTO à distance** (programme « 30 min ») | Séance `pending` ; la console la prend au tour d'interrogation suivant, repasse ses propres portes, l'arme ; la séance passe `active` avec le nom du pratiquant, sa FC max, son âge (35) et le nom du lanceur. |
| 11 | Second lancement pendant que le premier attend | Refusé : « A session is already waiting for this machine ». |
| 12 | Télémétrie et état en direct pendant la séance | `getSessionTelemetry` et `getMachineLive` renvoient les points à 1 Hz et un état non périmé. |
| 13 | **Arrêt demandé à distance** (`requestStop`) pendant l'échauffement | La console l'exécute comme un arrêt ordinaire, attribué au tableau de bord ; après la phase de récupération la séance passe `completed`, raison `operator_stop: arret demande depuis le tableau de bord`. |
| 14 | Droits de lancement | Accordé au patient ; listé avec le nom de celui qui l'a accordé ; refusé pour un admin (« Launch rights are granted to users; managers and admins already have them »). |
| 15 | Routes machine sans clé, puis avec une mauvaise clé | 401 dans les deux cas. |
| 16 | `users.getCurrentUser` après réglage de la FC max du compte | Fonctionne. Le défaut n° 3 de [convex.md](convex.md#9-défauts-connus-et-reste-à-faire) est donc corrigé. |

### Ce que l'essai a trouvé

| Constat | Conséquence |
|---|---|
| **Séance orpheline après un arrêt de la console.** Si le processus de la console s'arrête pendant une séance (arrêt du conteneur, coupure de courant), il met bien la consigne à zéro, mais il n'envoie pas la fin de séance à Convex. Au redémarrage il ne la reprend pas non plus. | Le 1er octobre, la séance restait `active` dans Convex indéfiniment : la machine repassait `online` au redémarrage, mais l'historique gardait une séance « en cours » qui ne l'était plus. Corrigé depuis des deux côtés : la console de ce dépôt envoie cette fin à son démarrage suivant (ANH-129), et Convex marque « interrompue, fin inconnue » une séance dont il n'a plus de nouvelles depuis 10 min (ANH-216, ANH-231), en production depuis le redéploiement du 29 octobre 2026. Pas encore rejoué avec une vraie console. |
| Avec l'ECG **simulé** de la console, la FC devient par moments « non fiable » : le superviseur lève la règle `hr_stale` (« no fresh trustworthy heart rate »), gèle ou réduit la vitesse. En séance AUTO le moteur n'avait pas démarré après une minute d'échauffement ; en séance manuelle la vitesse a été réduite après le palier. | C'est le superviseur qui fait son travail face à un signal simulé bruité, pas un défaut de Convex ni du site. Mais une démonstration d'une séance AUTO complète n'est pas possible aujourd'hui avec la console en simulation : il faut d'abord comprendre pourquoi son ECG simulé perd la confirmation dès que le bras tourne. |
| Les séances démarrées à la machine n'ont pas de pratiquant (`userId` absent). | Déjà connu (défaut n° 4 de convex.md) ; confirmé. |

### Ce que l'essai ne couvre pas

- Cet essai n'a ouvert aucune page du site. Les pages l'ont été le lendemain
  (section 5.4).
- Les rôles `gestionnaire` et `user` n'ont pas appelé de fonction d'écriture :
  seul un admin l'a fait.
- Rien sur du vrai matériel.

---

## 5. Le site sur Vercel et en local

### 5.1 Comment il se déploie

**Un push ne déploie plus rien dès que son commit contient le `vercel.json` de
la racine du dépôt.** Le projet Vercel `anheart` reste relié au dépôt GitHub
`anheartpro-byte/Anheart`, mais ce fichier coupe les déploiements déclenchés
par Git, pour toutes les branches
(`git.deploymentEnabled: false`,
[documentation Vercel](https://vercel.com/docs/project-configuration/git-configuration#turning-off-all-automatic-deployments)).
Les deux projets Vercel reliés au dépôt, `anheart` (le site) et
`anheart-simulation` ([section 6](#6-le-moteur-de-simulation-hébergé)),
construisent depuis la racine du dépôt : ils lisent ce même fichier.

La règle suit le commit poussé, pas la branche. Constat du 7 octobre 2026 sur
la PR #40, qui apporte ce fichier : son premier commit, poussé sur une branche
de travail, n'a reçu de Vercel ni déploiement ni statut, pour aucun des deux
projets ; un commit d'une autre branche, sans le fichier, poussé quelques
minutes plus tôt, avait reçu les deux statuts. Ce constat vaut pour une branche de
travail : aucun push n'a été fait sur `main` (voir
[plus bas](#avant-et-après-larrivée-sur-main)).

Le site et la simulation se déploient par deux boutons de GitHub, dans l'onglet
**Actions** du dépôt :

| Workflow (colonne de gauche d'Actions) | Branche déployée | Vers | Ce qu'il exige |
|---|---|---|---|
| « Déployer en production (main) » | `main` | la production ([section 1](#1-les-environnements)) | le mot `production` saisi dans le champ de confirmation ; l'environnement GitHub `production` et son approbation |
| « Déployer la préversion (develop) » | `develop` | une préversion Vercel, à une adresse nouvelle à chaque déploiement | l'environnement GitHub `preview` ; si le site est choisi, les mots `données de production` saisis dans le champ prévu ([section 5.2](#52-les-préversions-pointent-sur-la-production)) |

Un troisième bouton, « Release en production (main) », est la pipeline de
release. **Pour une release, c'est elle qui déploie** le site et la simulation
en production, après avoir tout testé, tagué et déployé Convex : elle appelle
pour cela les jobs du bouton de production, une fois pour le site, puis une
fois pour la simulation, de sorte qu'il n'existe qu'une façon de déployer la
production sur Vercel ([release.md](release.md#la-pipeline-de-release)). Le
bouton « Déployer en production (main) » sert à redéployer un projet sans
release. Ce qui suit vaut pour les deux boutons du tableau.

**Avant de lancer : ce que les boutons ne vérifient pas.** C'est à la personne
qui clique de s'en assurer, et pour la production à celle qui approuve. Le
formulaire, le nom de l'exécution et le haut de sa page le rappellent.

- **Le site de production ne se déploie que dans la fenêtre du déploiement de
  Convex, jamais pendant une séance** ([§3.3](#33-vers-la-production)). Le
  bouton ne sait ni si Convex vient d'être déployé, ni si une séance est en
  cours.
- **Les gates ne sont pas vérifiées.** Le bouton déploie la tête de la branche
  telle qu'elle est, que sa CI soit verte, rouge ou encore en cours : regarder
  les vérifications du commit avant de cliquer.
- **Une préversion du site lit et écrit les données de production**, tant que
  les variables Preview de Vercel ne sont pas séparées
  ([section 5.2](#52-les-préversions-pointent-sur-la-production)).

Pour lancer un déploiement :

1. **Actions**, cliquer sur le nom du workflow, puis **Run workflow**.
2. « Use workflow from » : laisser `main` pour la production ; **choisir
   `develop`** pour la préversion (GitHub propose `main` par défaut). Sur toute
   autre branche, le bouton refuse avec le message « Mauvaise branche » et rien
   n'est déployé.
3. « Quoi déployer » : `site`, `simulation` ou `site et simulation`.
4. Pour la production, écrire `production` dans le champ de confirmation. Pour
   une préversion qui comprend le site, écrire `données de production` dans le
   champ prévu (`donnees de production`, sans accent, est accepté aussi) ; la
   simulation seule ne demande rien. Tout autre texte est refusé
   (« Confirmation refusée », « Accord manquant ») et rien n'est déployé.
5. **Run workflow**. Pour la production, approuver l'exécution quand GitHub le
   demande (« Review deployments »).
6. La page de l'exécution donne, dans son résumé, le commit déployé et
   l'adresse obtenue.

Le commit déployé est la tête de la branche au moment du clic, et seulement
tant qu'elle l'est encore. Si la branche a avancé entre le clic et le début du
déploiement (une approbation tardive), ou si une ancienne exécution est relancée
(« Re-run »), le job refuse avec le message « Exécution périmée » et ne déploie
pas son projet : lancer une nouvelle exécution par **Run workflow**. Relancer
une exécution dont le commit est encore la tête de la branche redéploie ce
commit ; c'est un vrai déploiement, soumis aux mêmes règles.

Avec `site et simulation`, les deux projets sont déployés par deux jobs qui
tournent côte à côte, et chacun ne parle que du sien : si l'un échoue, l'autre a
pu déployer. Lire le résultat de chacun.

Deux déploiements de la même cible ne se chevauchent pas : le second attend la
fin du premier. Chaque déploiement compte dans la limite du compte (offre
Hobby : 100 déploiements par jour).

Ce que fait le bouton pour le site, sur un runner GitHub
(`.github/workflows/deploy-production.yml` et `deploy-preview.yml`). C'est la
procédure que Vercel documente pour GitHub Actions
([guide Vercel](https://vercel.com/kb/guide/how-can-i-use-github-actions-with-vercel)) :

1. `vercel pull` lit les réglages du projet `anheart` et les variables de
   l'environnement visé (Production ou Preview) ;
2. l'étape `Marquer la construction du commit` écrit `public/commit.txt` avec
   le SHA complet, en minuscules, du checkout, suivi d'un saut de ligne. Le
   fichier est généré après le checkout et n'est jamais commité ; il est servi
   à `/commit.txt` ;
3. `vercel build` construit le site : `npm install`, puis `npm run build`, sur
   Node 24, comme le faisait Vercel à chaque push ;
4. `vercel deploy --prebuilt` envoie ce qui a été construit et rend l'adresse.

La pipeline de release lit `/commit.txt` après son déploiement et exige ce SHA
exact, même si la version affichée par le site n'a pas changé. Ce fichier est
écrit par ces workflows seulement : un déploiement lancé hors des boutons peut
ne pas le contenir, et la pipeline ne vérifie que les déploiements de ses
propres jobs.

La CLI Vercel est installée à une version figée (`VERCEL_CLI_VERSION`, en tête
des deux workflows : 62.1.0, celle que l'image de construction de Vercel
utilisait pour le site le 7 octobre 2026). Le jeton n'est remis qu'aux étapes
qui appellent Vercel, jamais à l'installation ni à la construction. Pour la
simulation, le bouton suit une autre procédure, celle de `deploy.sh`
([section 6.4](#64-redéployer)).

Conséquence de la construction hors de Vercel : `vercel pull` écrit sur le
disque du runner GitHub, le temps du job, les variables de l'environnement visé
dont Vercel rend encore la valeur (type « Config »), et elles seules arrivent à
la construction. `NEXT_PUBLIC_CONVEX_URL` et
`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, que le site fige à la construction,
doivent être de ce type. Vercel ne rend plus la valeur d'une variable de type
« Secret » (ancien nom : « Sensitive ») une fois enregistrée
([documentation Vercel](https://vercel.com/docs/environment-variables/sensitive-environment-variables)) :
elle n'arrive pas sur le runner, la construction n'en a pas besoin, et Vercel
la donne au site à l'exécution. C'est pourquoi `CLERK_SECRET_KEY` doit être de
ce type avant le premier clic sur `site`
([section 5.5, étape 3](#55-réglages-à-faire-une-fois-à-la-main)). Aucune étape
des workflows n'affiche ni n'envoie ce que `vercel pull` a écrit, et un test le
tient. Le type de ces variables dans le projet n'a pas été relevé.

#### Avant et après l'arrivée sur `main`

Ce qui précède dépend de la présence de trois fichiers sur `main` :
`vercel.json` et les deux workflows. Au 7 octobre 2026 ils n'y sont pas.

- **Les boutons.** GitHub n'affiche « Run workflow » que pour un workflow
  présent sur la branche par défaut du dépôt, `main`. Tant que les deux
  fichiers de workflow n'y sont pas, aucun bouton n'apparaît et rien ne peut
  être déployé depuis GitHub.
- **Les pushs sur `main`.** `main` ne contient pas encore `vercel.json` : un
  push sur `main` qui ne l'apporte pas (une correction faite directement sur
  `main`, par exemple) **déploie encore le site de production tout seul**. Le
  commit qui apporte le fichier sur `main` (la fusion de la première release,
  ou une PR dédiée) ne devrait pas être déployé, puisque la règle suit le
  commit. **Ce n'est pas constaté** : `main` est la branche de production des
  deux projets, et aucun push n'y a été fait. Le vérifier au premier push sur
  `main`, dans Vercel ou sur le commit dans GitHub (aucun statut « Vercel »).
- **Les autres branches.** Une branche partie de `develop` après ANH-198
  contient `vercel.json` : ses pushs ne déploient rien. Une branche plus
  ancienne crée encore deux préversions à chaque push, jusqu'à ce qu'elle
  reprenne `develop`.

Une fois les trois fichiers sur `main` et ce constat fait, plus aucun push ne
déploie : restent les deux boutons, et `deploy.sh` en secours pour la simulation
([section 6.4](#64-redéployer)).

### 5.2 Les préversions pointent sur la production

Comme les variables Vercel sont les mêmes partout (section 2), **une préversion
du site parle au Convex de production et au Clerk de production**. Tant que
c'est le cas, la préversion déployée par le bouton :

- demande un compte de production pour se connecter ;
- **lit et écrit les données de production** (comptes, machines, séances) : ce
  qu'on y fait est fait en production ;
- appelle le Convex de production avec le code de `develop` : toute page qui
  utilise une fonction absente de la production échoue.

Ce n'est donc pas un bac à sable. Le bouton de préversion l'écrit dans son
formulaire et, dès que le site est choisi, exige que la personne écrive
`données de production` pour l'accepter. La simulation seule ne demande rien.

Pour qu'une préversion serve à tester, l'environnement « Preview » du projet
Vercel `anheart` doit recevoir ses propres valeurs : `NEXT_PUBLIC_CONVEX_URL` du
développement, et les deux clés Clerk de développement, **sans toucher aux
valeurs de la production**. La marche exacte est la dernière étape de la
[section 5.5](#55-réglages-à-faire-une-fois-à-la-main). Les deux variables
`NEXT_PUBLIC_...` sont figées à la construction : après le réglage, relancer le
bouton de préversion pour qu'il prenne effet. Une fois les variables séparées,
le champ d'accord du bouton est à retirer (même étape).

L'adresse d'une préversion est protégée par la connexion Vercel (réglage
« Vercel Authentication » du projet `anheart`, relevé le 7 octobre 2026) : il
faut être connecté au compte Vercel du client pour l'ouvrir.

La simulation hébergée n'est pas concernée : elle ne lit aucune donnée
([section 6.1](#61-ce-que-cest)).

### 5.3 Lancer le site en local sur le Convex de développement

```sh
npm install
npm run dev:frontend         # next dev seul ; npm run dev lance aussi convex dev
```

Il faut dans `.env.local` : `NEXT_PUBLIC_CONVEX_URL` (déjà écrit),
`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (déjà écrit) et `CLERK_SECRET_KEY` de
l'instance Clerk de **développement**. Sans la clé secrète, toute page répond
500 : « Missing secretKey ».

### 5.4 Séance de captures du 2 octobre 2026

Le site a tourné en local (`next dev`, port 3100) contre le Convex de
développement, avec une console de Pi en simulation complète reliée par sa clé.
Un navigateur piloté par script a ouvert les pages et pris les captures du
[guide du tableau de bord](guides/guide-tableau-de-bord.md) (37 fichiers
`docs/guides/img/site-*.png`).

Trois comptes de démonstration ont été créés dans l'instance Clerk de
**développement**, par son API d'administration (l'inscription par le
formulaire est protégée contre les robots) :

| Compte | Rôle | Réglages |
|---|---|---|
| Claire Martin, `claire.martin@example.com` | admin | - |
| Julien Bernard, `julien.bernard@example.com` | gestionnaire | gère la machine « Banc de test (simulation) », et les patients Léa Dubois et Pratiquant Test |
| Léa Dubois, `lea.dubois@example.com` | user | FC max 182, née en 1992, droit de lancement sur la machine de test |

Ces comptes, leurs lignes dans Convex et les séances de démonstration sont
restés dans les données de développement. Les supprimer : dans Clerk
(Development, Users) puis dans la page **Utilisateurs** du site.

Ce que les écrans ont montré, y compris les défauts, est consigné dans le guide,
[§9.4](guides/guide-tableau-de-bord.md#94-ce-que-les-vrais-écrans-ont-montré-2-octobre-2026).
Limites : les formulaires n'ont pas été soumis depuis le navigateur ; les
écritures (rôles, droits, physiologie, lancement, arrêt) ont été faites par la
ligne de commande, au nom des comptes de démonstration.

### 5.5 Réglages à faire une fois, à la main

Rien de ce qui suit n'est fait par le dépôt, et rien n'en a été fait par
ANH-198. C'est au chef de projet, dans cet ordre. L'étape 4 est faite depuis le
7 octobre 2026 ; elle reste écrite à sa place, pour que les numéros cités
ailleurs restent valables. Les suites de commandes de cette section sont
déduites des réglages relevés le 7 octobre 2026 ; aucune n'a été exécutée sur
le dépôt. Seules des fusions ont été simulées ce jour-là, sans toucher à aucune
branche : celle de la release (voie A) et celles de la voie B (son point 5).

**1. Créer les deux environnements GitHub.** Dans le dépôt : **Settings**,
**Environments**, **New environment**.

| Environnement | Réglages |
|---|---|
| `production` | « Required reviewers » : la ou les personnes qui approuvent un déploiement en production (ne pas cocher « Prevent self-review » si la même personne lance et approuve). Décocher « Allow administrators to bypass configured protection rules ». « Deployment branches and tags » : « Selected branches and tags », avec la seule branche `main` (type branche, aucun tag ni motif). Ne pas choisir « Protected branches only » : `develop` est aussi protégée. |
| `preview` | « Deployment branches and tags » : « Selected branches and tags », avec la seule branche `develop`. Sans approbation par défaut : lire ce que cela veut dire à l'étape 2. |

Le faire **avant** le premier lancement : GitHub crée tout seul, sans aucune
règle, un environnement qui n'existe pas encore. GitHub ne distingue pas les
majuscules dans le nom d'un environnement : si la liste en montre déjà un
nommé `Production` ou `Preview`, créé sans règle par un outil relié au dépôt,
c'est lui que les workflows utilisent, et c'est lui qu'il faut régler.

Le relevé du 15 octobre 2026, en lecture seule, montre `Production` sans aucune
règle et avec le contournement administrateur permis. Ces réglages restent à
faire par le chef de projet.

Les deux boutons de déploiement s'en remettent à ces règles. **La pipeline de
release, elle, les lit** avant toute chose : elle exige au moins un relecteur,
`can_admins_bypass: false`, `custom_branch_policies: true` et
`protected_branches: false`, puis exactement une règle autorisant `main` de
type `branch` (et `total_count: 1`). Elle ne lit cette liste que si les règles
personnalisées sont activées. Une règle absente, incorrecte ou illisible fait
refuser une release réelle (message « Environnement non protégé ») ; une
exécution à blanc le signale par un avertissement.

**2. Créer le jeton Vercel et enregistrer les quatre secrets, dans les deux
environnements et nulle part ailleurs.**

| Secret | Valeur | Où la trouver |
|---|---|---|
| `VERCEL_TOKEN` | un jeton d'accès du compte Vercel du client | Vercel, **Account Settings**, **Tokens**, créer un jeton : portée « Anheart's projects », avec une date d'expiration. La valeur n'est affichée qu'une fois. |
| `VERCEL_ORG_ID` | l'identifiant de l'équipe (il commence par `team_`) | Vercel, équipe « Anheart's projects », **Settings**, **General**, « Team ID » |
| `VERCEL_PROJECT_ID_SITE` | l'identifiant du projet `anheart` (il commence par `prj_`) | Vercel, projet `anheart`, **Settings**, **General**, « Project ID » |
| `VERCEL_PROJECT_ID_SIMULATION` | l'identifiant du projet `anheart-simulation` | Vercel, projet `anheart-simulation`, **Settings**, **General**, « Project ID » |

Les enregistrer comme **secrets d'environnement** : **Settings**,
**Environments**, l'environnement, « Environment secrets ». Les quatre noms dans
`production`, les quatre mêmes dans `preview`.

**Ne pas les enregistrer comme secrets du dépôt** (**Settings**, **Secrets and
variables**, **Actions**, « Repository secrets »). Un secret du dépôt est remis
à tout workflow du dépôt, y compris à un workflow modifié sur une autre branche.
Un secret d'environnement n'est remis qu'à un job qui passe par cet
environnement : c'est la restriction de branche de l'étape 1 qui empêche une
autre branche de s'en servir, et l'approbation qui garde la production.

**Le même jeton se trouve dans `preview`, sans approbation.** Un jeton Vercel
n'est pas limité à un environnement de Vercel : celui de `preview` a les mêmes
droits que celui de `production`, sur les deux projets. La seule barrière de
`preview` est sa restriction à la branche `develop`. Ce qui garde ce jeton est
donc la protection de `develop` (PR obligatoire, vérifications obligatoires,
avis indépendant), pas une personne qui approuve. Pour la même garantie qu'en
production, exiger aussi une approbation sur `preview` (« Required
reviewers ») : chaque préversion demande alors un clic de plus.

S'il manque un secret, le job échoue aussitôt avec le message « Secret
manquant » et le nom du secret ; aucune valeur n'est jamais affichée. À
l'expiration du jeton, les boutons échouent à la première étape qui appelle
Vercel : créer un nouveau jeton et remplacer la valeur de `VERCEL_TOKEN` dans
les deux environnements.

**Pipeline de release : un cinquième secret, dans `production` seulement.** La
pipeline déploie le site et la simulation par les jobs du bouton de
production : elle lit donc les quatre secrets ci-dessus, là où ils sont déjà.
Pour Convex, elle en lit un de plus :

| Secret | Valeur | Où la trouver |
|---|---|---|
| `CONVEX_DEPLOY_KEY` | la clé de déploiement de la **production** de Convex. Elle commence par `prod:`, suivi du nom du déploiement de production ([section 1](#1-les-environnements)) et d'une barre verticale | tableau de bord Convex, projet `anheart`, déploiement **Production** choisi dans le sélecteur du haut, **Settings**, « URL & Deploy Key » ([section 2](#2-les-clés-et-où-elles-sont-rangées)) |

L'enregistrer comme **secret de l'environnement `production`**, comme les
quatre autres, et **ne pas l'enregistrer dans `preview`** ni parmi les secrets
du dépôt : avec cette clé on déploie le backend de production. Avant de s'en
servir, la pipeline compare ce que la clé dit de sa cible avec le nom du
déploiement de production : une clé de développement, de préversion, de projet,
ou celle d'un autre déploiement est refusée (« Mauvaise clé »), sans que rien
de la clé soit affiché.

**Aucune variable n'est à créer.** Ce que la pipeline tient pour la production
(le nom du déploiement Convex, l'adresse du site et celle de la simulation
qu'elle vérifie après chaque déploiement) est écrit en tête de
`.github/workflows/release.yml`, avec les valeurs de la
[section 1](#1-les-environnements), et un test compare les deux
(`scripts/ci/release-workflow.test.mjs`). Changer la cible de la production
passe donc par une PR relue, pas par un réglage.

**3. Dans Vercel, avant le premier clic sur `site` : rendre secrètes les
variables de serveur.** Pour construire le site, le bouton lit les variables du
projet `anheart`, et `vercel pull` écrit sur le disque du runner GitHub celles
dont Vercel rend encore la valeur
([section 5.1](#51-comment-il-se-déploie)). Projet `anheart`, **Settings**,
**Environment Variables** : `CLERK_SECRET_KEY`, et toute autre variable de
serveur qui est un secret, doit être de type « Secret » (ancien nom :
« Sensitive »). Elle n'est alors plus remise au runner, et le site la reçoit
toujours à l'exécution. Si l'écran ne propose pas de changer le type d'une
variable existante, la supprimer puis la recréer avec la même valeur, les mêmes
environnements et le type « Secret » : un changement de variable ne touche que
les déploiements suivants, pas celui qui est en ligne. Laisser
`NEXT_PUBLIC_CONVEX_URL` et `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` en type
« Config » : le site les fige à la construction, et elles sont publiques par
nature.

**4. Retirer de la protection de `main` les deux vérifications Vercel. Fait le
7 octobre 2026 : il n'y a plus rien à faire ici.** L'étape garde son numéro,
que d'autres pages citent.

Ce qui a été fait, et pourquoi. `main` exigeait neuf vérifications, dont les
deux que Vercel posait sur chaque commit. Un commit qui contient `vercel.json`
ne les reçoit plus : elles seraient restées en attente pour toujours, et aucune
PR vers `main` n'aurait pu être fusionnée, ni la première release ni une PR
dédiée. Elles ont été retirées, comme sur `develop` le même jour. Deux autres
règles de `main` ont été levées ce jour-là, sur décision du chef de projet
(une release, c'est fusionner `develop` dans `main`, puis poser les tags ;
ANH-206) : l'historique linéaire, qui interdisait le commit de fusion de la
release, et l'obligation d'une branche à jour avec `main`.

Protection des deux branches, lue par l'API de GitHub le 7 octobre 2026, après
ces changements :

| Règle | `main` | `develop` |
|---|---|---|
| PR obligatoire, aucun push direct | oui | oui |
| Vérifications obligatoires | `pi-gate`, `simulation-gate`, `convex-tests`, `web`, `audit`, `docs` et `agent-review/R1` | les sept mêmes |
| Branche à jour avec la branche visée avant la fusion | **non** | oui |
| Historique linéaire (aucun commit de fusion) | **non** | oui |
| Approbations exigées par GitHub | 0 | 0 |
| Conversations résolues | oui | oui |
| Push forcé, suppression de la branche | interdits | interdits |
| Règles appliquées aux administrateurs | oui | oui |

Plus aucune vérification Vercel n'est exigée, sur aucune des deux branches. Le
dépôt permet les trois méthodes de fusion (commit de fusion, squash, rebase) ;
sur `develop`, l'historique linéaire écarte le commit de fusion. Aucun jeu de
règles (« ruleset ») ne s'ajoute à ces deux protections. Pour relire, les deux
protections entières puis la seule liste des vérifications obligatoires de
`main` :

```sh
gh api repos/anheartpro-byte/Anheart/branches/main/protection
gh api repos/anheartpro-byte/Anheart/branches/develop/protection
gh api repos/anheartpro-byte/Anheart/branches/main/protection/required_status_checks --jq '.contexts'
```

**5. Faire arriver trois fichiers sur `main`** : `vercel.json`,
`.github/workflows/deploy-production.yml` et
`.github/workflows/deploy-preview.yml`. Ce qui reste vrai d'ici là est dit dans
[Avant et après l'arrivée sur `main`](#avant-et-après-larrivée-sur-main). Deux
voies.

*Voie A, la plus simple : la première release* (`develop` vers `main`,
[release.md](release.md#3-le-déroulé)). Elle apporte tout, et les boutons
n'existent qu'après elle. Elle ne demande aucun réglage de protection de plus :
l'étape 4 est faite.

La PR de release se fusionne par un commit de fusion, comme le demande
[release.md, étape 6](release.md#3-le-déroulé) : `main` n'exige plus
d'historique linéaire, et plus rien dans ses règles ne s'y oppose (étape 4). La
fusion a été simulée le 7 octobre 2026, sans toucher à aucune branche : elle se
fait sans conflit et donne exactement les fichiers de `develop`. Aucune PR de
release n'a encore été ouverte : le geste lui-même, dans GitHub, n'est pas
essayé.

Une précaution pour cette première fusion : qu'un push sur `main` ne déploie plus
n'a été constaté que sur des branches de travail. La release apporte le nouveau
site ; s'il partait quand même en production à la fusion, il tournerait contre
l'ancien Convex ([§3.3](#33-vers-la-production)). Fusionner donc cette première
release dans la fenêtre du déploiement de Convex, puis regarder le commit
obtenu sur `main` : aucun statut « Vercel », aucun déploiement (les deux
commandes du point 4 de la voie B).

*Voie B : une PR dédiée vers `main`, pour avoir les boutons avant la première
release.* Elle fait aussi constater sur `main`, avec un commit qui ne change
pas le site, qu'un push n'y déploie plus. Elle coûte un changement temporaire
de protection, fait puis défait : sur `main`, les six gates retirées des
vérifications obligatoires le temps de fusionner la PR dédiée (points 2 et 3).
`main` les exige toujours (étape 4), et aucune branche partie de `main` ne peut
les faire tourner : `main` ne contient pas encore la CI
(`.github/workflows/ci.yml` n'y est pas, relevé le 7 octobre 2026), si bien
que rien ne les lance sur une telle branche.

Elle ne coûte plus rien sur `develop`. Tant que `main` exigeait une branche à
jour, `develop` devait reprendre le commit de la PR dédiée par un commit de
fusion, ce qui demandait de lever un moment son historique linéaire. `main`
n'exige plus une branche à jour (étape 4) : `develop` reste telle quelle
(point 5).

1. Créer la branche à partir de `main`, avec les trois fichiers tels qu'ils
   sont sur `develop`, et ouvrir la PR :

   ```sh
   git fetch origin
   git switch -c feature/anh-198-boutons-de-deploiement-sur-main origin/main
   git checkout origin/develop -- vercel.json .github/workflows/deploy-production.yml .github/workflows/deploy-preview.yml
   git commit -m "ANH-198: apporter sur main les boutons de déploiement Vercel"
   git push -u origin feature/anh-198-boutons-de-deploiement-sur-main
   gh pr create --base main --title "ANH-198 : apporter sur main les boutons de déploiement Vercel" --body "Trois fichiers repris de develop, sans autre changement."
   ```

2. Dans la règle de `main` (dans le dépôt : **Settings**, **Branches**, la
   règle de `main`, **Edit**, « Require status checks to pass before
   merging »), retirer **le temps de cette fusion** les six gates des
   vérifications obligatoires (`pi-gate`, `simulation-gate`, `convex-tests`,
   `web`, `audit`, `docs`), puis **Save changes** : elles ne peuvent pas
   répondre sur cette PR. Garder `agent-review/R1` : l'avis indépendant sur le
   commit reste exigé.
3. Fusionner la PR en **squash**, puis **remettre aussitôt les six gates** dans
   la règle de `main`, et relire la liste avec la dernière commande de
   l'étape 4.
4. Deux minutes après la fusion, constater sur le commit obtenu sur `main` que
   Vercel n'a rien lancé. Les deux commandes doivent répondre `0` :

   ```sh
   git fetch origin
   gh api "repos/anheartpro-byte/Anheart/commits/$(git rev-parse origin/main)/status" --jq '.total_count'
   gh api "repos/anheartpro-byte/Anheart/deployments?sha=$(git rev-parse origin/main)" --jq 'length'
   ```

   Si Vercel a déployé quand même, il a redéployé le site tel qu'il était déjà
   sur `main` : ne pas aller plus loin et le signaler.
5. Ne rien reprendre dans `develop`, et ne rien changer à sa protection. `main`
   porte maintenant un commit que `develop` n'a pas ; cela ne gêne plus la
   release, puisque `main` n'exige pas une branche à jour. À la fusion de la
   release, les trois fichiers arrivent des deux côtés avec le même contenu.
   Simulé le 7 octobre 2026, sans toucher à aucune branche : `develop`
   fusionnée dans un `main` qui porte ce commit, sans conflit, et le résultat a
   exactement les fichiers de `develop`.

   Une limite : si l'un des trois fichiers change sur `develop` avant la
   release, la PR de release est en conflit sur ce fichier (simulé de même :
   `CONFLICT (add/add)`) et ne peut pas être fusionnée telle quelle. Refaire
   alors les points 1 à 3, sous un autre nom de branche, pour apporter sur
   `main` la version du moment : les trois fichiers redeviennent identiques des
   deux côtés et le conflit disparaît (simulé de même). Le plus simple est de
   ne pas toucher à ces trois fichiers sur `develop` entre la PR dédiée et la
   release.

Avec la voie B, `main` ne contient pas encore la simulation hébergée : le
bouton de production refuse de la déployer (« Simulation absente ») et ne peut
déployer que le site, tel qu'il est sur `main`. La release qui suit la voie B
se fusionne comme celle de la voie A, par un commit de fusion.

**6. Séparer les variables de l'environnement « Preview » de Vercel**, pour
qu'une préversion du site ne lise plus les données de production
([section 5.2](#52-les-préversions-pointent-sur-la-production)). Projet
`anheart`, **Settings**, **Environment Variables**. Les variables ont
aujourd'hui la même valeur partout, celle de la production (section 2) ; une
même entrée y est donc cochée pour plusieurs environnements (les entrées
elles-mêmes n'ont pas été relevées). Pour `NEXT_PUBLIC_CONVEX_URL`,
`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` et `CLERK_SECRET_KEY`, dans cet ordre pour
chacune :

1. ouvrir l'entrée partagée, **décocher « Preview » sans toucher à sa valeur**,
   enregistrer. Ne pas modifier la valeur de cette entrée : c'est celle de la
   production, et la prochaine construction de production la prendrait ;
2. créer une **nouvelle** entrée du même nom, cochée pour « Preview » seulement,
   avec la valeur de développement : `https://standing-jay-887.convex.cloud`
   pour Convex, les deux clés de l'instance Clerk de développement pour Clerk
   (la clé secrète en type « Secret »).

`CLERK_JWT_ISSUER_DOMAIN` peut rester telle quelle : le site ne la lit pas.
Relancer ensuite le bouton de préversion avec `site`, et vérifier sur la
préversion qu'elle demande un compte de l'instance Clerk de développement.

Ce constat fait, retirer du workflow de préversion ce qui n'a plus lieu d'être,
par une PR ordinaire : le champ `production_data`, l'étape « Exiger l'accord sur
les données de production », la phrase du nom de l'exécution et celle du
résumé, avec leurs tests. D'ici là le bouton continue de demander l'accord, à
tort mais sans danger.

**7. Avant la première release réelle par la pipeline.** La pipeline et les
workflows qu'elle appelle arrivent sur `main` avec la première release (étape
5, voie A) : son bouton n'existe qu'ensuite, et il sert dès cette première
release pour ses tags et ses déploiements
([release.md](release.md#3-le-déroulé)). Ce que le dépôt ne fait pas, et que
la pipeline ne vérifie pas :

| Quoi | Où c'est décrit |
|---|---|
| Les étapes 1 et 2 ci-dessus : l'environnement `production` et ses règles, les quatre secrets Vercel, `CONVEX_DEPLOY_KEY` | ci-dessus |
| L'étape 3 : les variables de serveur du projet Vercel en type « Secret » | ci-dessus |
| Le modèle de jeton Clerk de production, qui doit émettre `email` et `email_verified` | [convex.md](convex.md#activer-le-multi-organisation), partie B |
| Les contrôles de données de la section 3 : le schéma contre les données de production, la physiologie déjà enregistrée | [§3.3](#33-vers-la-production), points 1 et 7 ; [§3.5](#35-vérifier-la-physiologie-déjà-enregistrée) |
| L'ordre avec les consoles en service | [§3.4](#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles) |
| Les migrations et le premier admin, juste après le déploiement de Convex | [§3.3](#33-vers-la-production), points 4 à 6 |
| L'avis indépendant `agent-review/R1` sur le candidat, sans lequel aucun tag n'est posé | [release.md](release.md#lavis-indépendant-sur-une-release) |

Premier essai conseillé, une fois les étapes 1 à 5 faites : le bouton de
préversion avec `simulation`, qui ne touche à aucune donnée. Puis la pipeline
de release **à blanc**, qui ne tague et ne déploie rien : elle dit ce qu'une
release réelle ferait, et ce qui lui manque encore.

---

## 6. Le moteur de simulation hébergé

### 6.1 Ce que c'est

Le même moteur que `python -m simulation.live` (voir
[framework-de-test.md](framework-de-test.md#7-le-visualiseur-2d--simulationlive)),
servi par une fonction Vercel : la page du visualiseur 2D, la liste des
scénarios, et un flux qui exécute **un scénario à la demande** avec le vrai code
de `raspberry-pi/src` contre le variateur, la physiologie et l'ECG simulés.

Il ne parle à **aucune machine** : ni port Modbus, ni BITalino, ni Convex.

- En ligne : <https://anheart-simulation.vercel.app>
- Un scénario en direct : `https://anheart-simulation.vercel.app/viewer/index.html?live=manual_27_rpm&speed=20`
- Le rapport de la dernière batterie lancée en local : `/report.html`

![Le visualiseur hébergé pendant le scénario manual_27_rpm à 40x : capsule, pratiquant, vitesse de sortie, g aux pieds, état du variateur](guides/img/simulation-hebergee-manuel-27.png)

*Capture réelle du 1er octobre 2026, prise sur `anheart-simulation.vercel.app`.*

Le lien court `/?live=...` perd ses paramètres sur la version en ligne
aujourd'hui : passer par `/viewer/index.html?live=...`. C'est corrigé dans
`app.py` et prendra effet au prochain déploiement en production.

La page du visualiseur a changé deux fois depuis la version en ligne (elle ne
lit une trace que sur son propre serveur ; elle affiche le contenu d'une trace
comme du texte et déclare ce qu'elle a le droit de charger, voir
[framework-de-test.md](framework-de-test.md#73-ce-que-la-page-affiche-dune-trace-et-ce-quelle-peut-charger)) :
la démonstration hébergée doit être redéployée ([section 6.4](#64-redéployer))
pour servir la page à jour.

> L'adresse est **publique** : quiconque la connaît peut lancer un scénario, ce
> qui consomme du temps de calcul sur le compte Vercel du client. Elle ne montre
> ni donnée de patient ni secret. Pour la restreindre, activer la protection des
> déploiements dans les réglages du projet Vercel, ou supprimer le projet.

### 6.2 Différences avec la version locale

| Local (`python -m simulation.live`) | Hébergé |
|---|---|
| 69 scénarios | 63 : les 6 scénarios en mode `dsp` (chaîne BioSPPy) sont refusés avec un message. BioSPPy n'est pas installé, et ces scénarios coûtent environ 50 ms de calcul par seconde simulée. |
| Un scénario peut être donné par son chemin de fichier | Par son **nom** seulement, dans la liste livrée. |
| Vitesse de 0,1x à 200x | De **10x** à 200x : la fonction s'arrête au bout de 300 s, et 45 minutes de scénario à 10x en font 270. |
| `clock=sim` disponible | Ignoré. |
| Relecture d'une trace (`?trace=out/...`) | Indisponible : les traces ne sont pas publiées. |

### 6.3 Les fichiers

L'application et l'assemblage autonome sont dans `deploy/simulation-vercel/` :

| Fichier | Rôle |
|---|---|
| `app.py` | L'application FastAPI : `/`, `/viewer`, `/api/scenarios`, `/api/catalogue`, `/stream`. |
| `bitalino.py` | Un substitut du paquet `bitalino` : `src/bitalino_client.py` l'importe au chargement, et le vrai paquet demande une pile Bluetooth. Il refuse toute connexion. |
| `requirements.txt` | Fichier d'entrée à bornes, sous-ensemble de `raspberry-pi/requirements-base.txt` (sans BioSPPy). `requirements-lock.txt` le fige avec ses dépendances transitives, sous la contrainte de ce fichier de base ; sa commande en tête porte `--exclude-newer 2026-10-21T00:00:00Z`. `build.sh` envoie `dist/requirements.txt` : une ligne `--require-hashes`, puis le contenu exact du verrou. |
| `vercel.json` | Durée maximale de la fonction : 300 s. |
| `build.sh` | Assemble `dist/` : ce dossier, `simulation/` (modules, scénarios, cohorte, géométrie CAO), `raspberry-pi/src` et `raspberry-pi/config`. |
| `deploy.sh` | `build.sh`, puis `vercel deploy`. |

Le projet Vercel `anheart-simulation` est relié au dépôt et construit depuis sa
racine, avec le preset **FastAPI**. Il lit donc le `vercel.json` de la racine,
qui coupe ses déploiements Git comme ceux du site
([section 5.1](#51-comment-il-se-déploie)) : **un push dont le commit contient
ce fichier ne crée plus de préversion de la simulation.**

Le dépôt garde deux dispositions de la même application :

- **l'assemblage autonome `dist/`**, fait par `build.sh`. C'est ce que
  déploient les deux boutons et `deploy.sh` ;
- **la racine du dépôt**, que Vercel construisait à chaque push. Le
  `pyproject.toml` racine déclare `simulation_app:app` comme point d'entrée, et
  sa table `[project]` porte les dépendances que Vercel installait avec `uv`.
  Elles correspondent au sous-ensemble hébergé ci-dessus ; garder les deux
  listes alignées lors d'une mise à jour (un test les compare).
  `simulation_app.py` charge la même application, les sources Pi et le
  substitut BITalino. Le `requirements.txt` racine inclut
  `deploy/simulation-vercel/requirements-lock.txt`
  pour les installations pip manuelles ; `.python-version` et le manifeste
  fixent Python 3.12. Plus aucun déploiement ne construit cette disposition :
  elle reste lançable en local ([section 6.4](#64-redéployer)) et couverte par
  les tests de l'adaptateur.

Le site garde son preset **Next.js** et ses commandes npm.

Le visualiseur est monté depuis `simulation/viewer/`. Vercel peut le promouvoir
sur son CDN, et le même fichier reste accessible en HTTP local. `build.sh`
l'embarque aussi dans le paquet autonome, en plus de `public/viewer/`.
Voir la [documentation FastAPI de Vercel](https://vercel.com/docs/frameworks/backend/fastapi).

### 6.4 Redéployer

La voie normale est celle des deux boutons de la
[section 5.1](#51-comment-il-se-déploie), en choisissant `simulation` : une
préversion depuis `develop`, la production (`anheart-simulation.vercel.app`)
depuis `main`. Le bouton reprend la procédure de `deploy.sh` : il lance
`build.sh` sur le commit de la branche, la CLI Vercel envoie `dist/`, et Vercel
construit la fonction. Rien de Python n'est installé sur le runner, et le
moteur hébergé ne lit aucune variable de son projet Vercel. Une préversion est
protégée par la connexion Vercel.

Après l'assemblage, l'étape `Marquer la construction du commit` écrit le SHA
complet, en minuscules, du checkout, suivi d'un saut de ligne, dans
`deploy/simulation-vercel/dist/public/viewer/commit.txt` et
`deploy/simulation-vercel/dist/simulation/viewer/commit.txt`. Les deux copies
ne contiennent rien d'autre et ne sont jamais commitées. Elles rendent le même
fichier accessible à `/viewer/commit.txt` : la première depuis les fichiers
publics servis par le CDN, la seconde depuis le montage `/viewer` de `app.py`.
Ce montage lit `ROOT / "viewer"` dans `deploy/simulation-vercel/app.py` ;
`ROOT` désigne `simulation/` dans `simulation/live.py`. La pipeline exige
ensuite le SHA exact, y compris si la page du visualiseur est identique à celle
du déploiement précédent.

Un déploiement par bouton part d'un checkout propre : il ne publie pas
`/report.html`, que `build.sh` n'embarque que si le rapport a été produit sur
le poste (`python -m simulation.quick --all`).

`deploy.sh` reste la procédure de secours, depuis un poste :

```sh
deploy/simulation-vercel/deploy.sh           # une préversion
deploy/simulation-vercel/deploy.sh --prod    # la production
```

Il faut une connexion de la CLI Vercel dans `.vercel-cli/` :
`npx vercel login --global-config .vercel-cli`. À la différence du bouton,
`deploy.sh` embarque le code **du disque** au moment de `build.sh`, pas un
commit ; il ne passe par aucune approbation ; et il prend la dernière version
de la CLI, pas une version figée. Il n'écrit pas les fichiers `commit.txt` ; la
pipeline ne vérifie que ses propres déploiements, lancés par les boutons.

Dans les deux cas, une modification de `raspberry-pi/src` ou de `simulation/`
ne change pas une version déjà hébergée : il faut redéployer.

> Le **tout premier** déploiement d'un projet Vercel est toujours affecté à la
> production, même sans `--prod`. C'est ce qui s'est passé le 1er octobre 2026.

pip et uv 0.13.0 lisent la ligne `--require-hashes` de
`dist/requirements.txt` et refusent toute ligne sans empreinte. uv 0.8.22
(celui de la CI) l'ignore avec un avertissement, mais vérifie quand même
chaque empreinte présente : une empreinte altérée est refusée, essai du
16 octobre 2026 sur un poste, sans l'option en ligne de commande. Il accepterait une ligne
sans empreinte, que le fichier ne contient pas puisque `build.sh` l'écrit
depuis le verrou et qu'un test le vérifie. C'est pourquoi chaque commande de
la CI passe aussi `--require-hashes` en ligne de commande. L'installateur et
la version qu'utilise Vercel ne sont pas connus ici : la construction sur
Vercel n'est pas constatée. `simulation-gate` installe cet assemblage avec
`--require-hashes` et sert une requête HTTP en CI.

Essayer en local avant de déployer :

```sh
deploy/simulation-vercel/build.sh
cd deploy/simulation-vercel/dist
python3.12 -m venv /tmp/simvenv && /tmp/simvenv/bin/pip install --require-hashes -r requirements.txt
/tmp/simvenv/bin/uvicorn app:app --port 8765
curl -N "http://127.0.0.1:8765/stream?scenario=manual_27_rpm&speed=200"
```

Depuis la racine, sans assemblage, on peut aussi lancer
`raspberry-pi/.venv/bin/uvicorn simulation_app:app --port 8765`
avec les dépendances hébergées installées dans cet environnement. Les deux
dispositions servent `/viewer/index.html` et le même flux de simulation.

Contrôles de l'adaptateur hébergé, depuis la racine :

```sh
raspberry-pi/.venv/bin/ruff check simulation_app.py deploy/simulation-vercel/app.py deploy/simulation-vercel/tests
raspberry-pi/.venv/bin/ruff format --check simulation_app.py deploy/simulation-vercel/app.py deploy/simulation-vercel/tests
raspberry-pi/.venv/bin/basedpyright --project pyproject.toml
raspberry-pi/.venv/bin/mypy --config-file pyproject.toml
raspberry-pi/.venv/bin/pytest deploy/simulation-vercel/tests
```

La CI lance la dernière de ces commandes, les tests, dans `simulation-gate` :
une vérification obligatoire, que la règle de chemins lance pour tout fichier
que ces tests lisent (`deploy/simulation-vercel/`, `simulation_app.py`,
`simulation/`, `raspberry-pi/src`, les deux listes de dépendances). Un test en
échec y bloque la fusion. Les quatre contrôles statiques au-dessus ne sont
lancés par aucun job : ils restent à lancer à la main.

---

## 7. Le Raspberry Pi

### 7.1 Ce qui est prêt, et ce qui ne l'est pas

| Prêt | Vérifié comment |
|---|---|
| L'image Docker lance la **console** (`python -m src.local_panel`), et rien d'autre. | Construite pour ARM64 (la même architecture que le Pi 4 et 5) : 1,31 Go, mesuré par la CI sur un runner arm64 (job `pi-install`, run 37610353541). |
| `scripts/anheart.service` : la même image lancée par systemd à l'allumage, sous le compte `anheart` et sans privilèges ([pi-image.md](pi-image.md#sous-quel-compte)), avec les seules classes de périphériques du câble et du capteur, réseau de l'hôte, relance 2 s après une sortie en erreur ou après 10 s sans signe de vie de la boucle de contrôle ([chien de garde](pi-image.md#le-chien-de-garde)), dans la limite de dix démarrages par demi-heure, délai d'arrêt de 60 s. | Test de bout en bout en CI, en simulation ([pi-image.md](pi-image.md#5-ce-que-la-ci-vérifie)) : service activé, `/healthz`, conteneur « healthy », console au repos après un arrêt du service en pleine séance, après un arrêt brutal, et après l'arrêt puis le rallumage de la machine de remplacement. La liaison avec Convex n'y est pas rejouée (clé de machine vide) ; elle l'avait été avec cette image lancée par Compose, avant ce changement (heartbeat et programmes reçus par le Convex de développement). |
| `scripts/install.sh` : installe un Pi neuf, sans rien réécrire ni redémarrer à la relance. | Même test, et `tests/test_pi_install.py` dans la gate du Pi. |
| Arrêt propre. | `docker stop` pendant une séance manuelle simulée : la console met la consigne à zéro, rend la liaison, sort avec le code 0. |
| Jeton d'accès quand la page n'écoute pas que sur la boucle locale. | 401 sans l'en-tête `x-anheart-token`, 200 avec. |
| `scripts/pi/preflight.sh` : contrôle avant démarrage, en lecture seule. | Lancé avec une bonne clé (accepté) puis une mauvaise (refusé). |

| Pas vérifié | Pourquoi |
|---|---|
| Le variateur réel depuis le conteneur (`/dev/ttyUSB0` ou `ftdi://`), sous le compte `anheart`. | Pas de Pi ni de variateur sous la main. Les droits du câble ne se constatent que là ([essai du durcissement](pi-image.md#essai-du-durcissement--à-faire-au-banc)). |
| Le BITalino réel depuis le conteneur (liaison `rfcomm`). | Idem. Le service lie le nœud sur le Pi avant de lancer la console (`bind-bitalino`) ; sans Bluetooth ou sans capteur appairé il le dit et la console démarre quand même. |
| Le navigateur en plein écran au démarrage du Pi. | Le fichier est fourni, il n'a jamais été essayé. |
| Le temps de construction de l'image sur un Pi. | Construit sur un Mac, et sur un runner arm64 de la CI. |
| L'installation par `scripts/install.sh` sur un vrai Pi, et le démarrage à l'allumage. | Exécutée seulement dans la machine de remplacement de la CI ([pi-image.md](pi-image.md#6-installer-un-vrai-raspberry-pi)). |

**`PROGRAMS_ENABLED` et `OCCUPANCY_OCCUPIED_ENABLED` restent à `false`** dans le
modèle de configuration : la machine déployée n'offre que le manuel banc, et le
bouton de lancement du site ne l'atteint pas. Les passer à `true` est une
décision de jalon (M5, M6), pas une étape de déploiement.

### 7.2 Préparer le Pi (une fois)

Sur un Raspberry Pi 4 ou 5, flasher l'image Raspberry Pi OS figée (fichier et
empreinte dans [pi-image.md](pi-image.md#le-système-du-pi)). Rien d'autre à
installer à la main : Docker et le service viennent du script de la section 7.3.

Appairer le BITalino (code 1234), une seule fois, quand il est sous la main :

```sh
bash scripts/pair_device.sh <adresse MAC du BITalino>
```

### 7.3 Copier et construire

Depuis le poste de développement, dans `raspberry-pi/` :

```sh
bash scripts/pi/deploy.sh pi@anheart-pi.local
```

Le script copie le dossier dans `~/anheart/raspberry-pi` du Pi, et rien de plus.
Puis, **sur le Pi** :

```sh
cd ~/anheart/raspberry-pi
sudo bash scripts/install.sh
```

`install.sh` installe Docker, crée le compte `anheart` et ses dossiers, écrit la
configuration si elle n'existe pas, ferme la configuration et les données,
éteint les mises à jour automatiques des paquets, construit l'image, installe
et démarre le service `anheart`, puis vérifie que la console répond. Il peut être relancé
sans risque : détail et versions figées dans [pi-image.md](pi-image.md).

### 7.4 Configurer

Sur le Pi, la configuration est `/etc/anheart/anheart.env`, créée par
`install.sh` à partir de `.env.pi.example` et lisible par root seul :

```sh
sudo nano /etc/anheart/anheart.env
```

Une ligne y est `CLÉ=valeur` et rien d'autre : ni guillemets, ni commentaire en
fin de ligne.

À remplir :

| Clé | Valeur |
|---|---|
| `CONVEX_URL` | L'hôte **`.convex.site`** du déploiement visé (section 1). |
| `MACHINE_API_KEY` | La clé de 64 caractères affichée **une seule fois** à la création de la machine sur le site (admin). Vide = aucune liaison au tableau de bord. |
| `MOTOR_PORT` | `/dev/ttyUSB0`, ou `ftdi://schneider:rs485/1` si le noyau ne reconnaît pas le câble Schneider. |
| `BITALINO_MAC` | L'adresse du BITalino appairé. Le service lie `/dev/rfcomm0` à cette adresse, sur le Pi, avant chaque démarrage de la console. |
| `ARM_RADIUS_M`, `LEG_TIP_RADIUS_M` | **À mesurer** sur la machine. Tous les g affichés en dépendent. |
| `MOTOR_MAX_RPM` | Le plafond de banc. Le modèle du Pi pose 1380, la plaque du moteur (27,7 tr/min au bras), depuis le 12 décembre 2026 ; sans la clé, 300 (environ 6 tr/min au bras). |

Toutes les clés sont décrites dans
[raspberry-pi.md](raspberry-pi.md#12-la-configuration-env).

**La configuration centralisée (contrat 1.15, ANH-141).** Une fois la
machine liée, la configuration se règle sur sa fiche du site et la console
l'applique au repos dans `/var/lib/anheart/data/config.applied.json`
([raspberry-pi.md, 12.7](raspberry-pi.md#127-la-configuration-tenue-par-le-tableau-de-bord-anh-141)).
Le `.env` reste la source des clés locales (lien, réseau, câblage STO,
identité des enregistrements), et de tout tant que rien n'est appliqué.

**Migration d'un banc existant.** Rien n'est à faire à la mise à jour : sans
`config.applied.json`, la console tourne sur son `.env` comme avant, et rien
ne bloque un banc.

1. Déployer Convex 1.15 d'abord (section 3.4), puis l'image du Pi. Poser
   `RECORD_MACHINE_ID` (l'identifiant de la machine sur le site) dans
   `/etc/anheart/anheart.env` : sans lui, la console ne demande aucune
   configuration et le dit.
2. Sur la fiche de la machine, un admin Anheart reporte les valeurs du `.env`
   en service dans une première révision (le formulaire part des valeurs par
   défaut du contrat). Une clé de sûreté qui change la fait approuver par un
   second admin Anheart.
3. Au repos suivant, la console applique d'elle même ce qui ne change que des
   clés d'exploitation ; une clé de sûreté qui change attend qu'un opérateur
   connecté appuie sur « Appliquer la configuration de sûreté » à la console,
   page Sécurité.
4. La fiche affiche « En attente de la machine » tant que la console n'a pas
   dit avoir appliqué la révision en vigueur, et « appliquée ≠ approuvée » si
   la révision appliquée n'est pas celle que dit le heartbeat. Chaque
   révision appliquée redémarre la console : espacer les approbations à la mise
   en service, pas plus de neuf en 30 minutes
   ([raspberry-pi.md, 12.7](raspberry-pi.md#127-la-configuration-tenue-par-le-tableau-de-bord-anh-141)).

Une clé du tableau de bord laissée dans le `.env` est ensuite ignorée, et le
journal le dit au démarrage ; la retirer du `.env` n'est pas obligatoire.

**Revenir au `.env`.** `sudo systemctl stop anheart`, retirer
`/var/lib/anheart/data/config.applied.json` (et `config.level.json` à côté
s'il est là), `sudo systemctl start anheart`.
C'est aussi le geste quand la console refuse de démarrer sur ce fichier
(`configuration: data/config.applied.json ... : le retirer pour revenir aux
cles du .env`, code 2) : un fichier abîmé, ou signé par une autre clé que
celle de l'image. **Une rotation de la clé du catalogue** fait ce second cas
sur toute console qui a appliqué une révision : la nouvelle image ne vérifie
plus le fichier signé par l'ancienne clé. Retirer le fichier au moment de
mettre l'image à jour ; la révision en vigueur, signée par la nouvelle clé,
redescend au repos suivant.

### 7.5 Vérifier, puis démarrer

```sh
sudo bash scripts/pi/preflight.sh
sudo systemctl restart anheart
journalctl -u anheart -f
```

`preflight.sh` contrôle Docker, la configuration (`/etc/anheart/anheart.env`), la présence du câble du variateur,
l'appairage du BITalino, la clé de la machine et le contrat du tableau de
bord. Il ne parle jamais au variateur. Il sort avec le code 1 s'il trouve un
point bloquant.

Pour le tableau de bord, il envoie une seule requête de lecture, celle que la
console envoie elle-même au repos (`GET /api/machine/training/poll`), et n'en
affiche jamais la réponse. Ce qu'il en dit :

| Réponse | Verdict |
|---|---|
| 200 avec une `server_contract_version` de la même majeure | `ok` : clé acceptée, contrat **servi**. C'est le seul cas où il le dit. |
| 200 sans version annoncée (un Convex antérieur au contrat répond ainsi) | `ok` pour la clé, puis `WARN` : le tableau de bord n'annonce pas de contrat, la console refusera tout lancement distant tant qu'il n'est pas mis à jour. Non bloquant : le reste fonctionne. |
| 200 avec une version d'une autre majeure | `ok` pour la clé, puis `WARN` : même conséquence. |
| 426 | `FAIL` : clé acceptée, mais le tableau de bord ne sert pas la majeure de cette console. |
| 401 | `FAIL` : clé refusée. |
| pas de réponse | `FAIL` : tableau de bord injoignable. |

Voir [l'ordre de mise à jour](#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles)
et [Versions et compatibilité](convex.md#11-versions-et-compatibilité).

La première ligne des journaux résume ce que la console a compris de sa
configuration, par exemple :

```text
Console du banc sur http://127.0.0.1:8090/ - MANUEL BANC (plafond 300 tr/min moteur; paliers 148/158 bpm) - variateur: ... - ECG (serial): ... - rayon 1.5 m, i = 49.79 - tableau de bord: https://standing-jay-887.convex.site
```

La page s'ouvre sur le Pi lui-même : `http://127.0.0.1:8090/`. Pour l'afficher
en plein écran à l'ouverture de session :

```sh
mkdir -p ~/.config/autostart
cp scripts/pi/anheart-kiosk.desktop ~/.config/autostart/
```

### 7.6 Arrêter, mettre à jour

Arrêter la console, sur le Pi :

```sh
sudo systemctl stop anheart     # la console met la consigne à zéro avant de sortir
```

Mettre à jour, console en marche et **au repos** :

```sh
bash scripts/pi/deploy.sh pi@anheart-pi.local   # depuis le poste de développement : nouvelles sources
sudo bash scripts/install.sh                    # sur le Pi : nouvelle image, service redémarré
```

`install.sh` refuse d'agir si la console du Pi n'est pas au repos : on ne
remplace pas le logiciel d'une machine qui tourne. `systemctl status anheart`
montre la version installée.

C'est ce geste que rappelle l'étape 6 de la pipeline de release, avec la
version du Pi qu'elle vient de taguer
([release.md](release.md#la-pipeline-de-release)). Cette étape ne touche
elle-même à aucune machine : la mise à jour à distance n'existe pas encore
(ANH-116). Avant d'installer, lire le niveau de validation de la version
([release.md, section 2](release.md#2-le-niveau-de-validation-dune-version-du-pi))
et l'ordre avec Convex
([section 3.4](#34-ordre-de-mise-à-jour-entre-convex-et-les-consoles)).

Un redémarrage (du conteneur, du Pi) **ne relance jamais un mouvement** : la
console revient au repos, en lecture seule. Si elle trouve le variateur activé
au démarrage, elle commande zéro, verrouille, et attend un acquittement de
l'opérateur. Une console qui redémarre trois fois en dix minutes après un arrêt non
propre revient hors service et n'arme plus rien jusqu'à ce qu'un opérateur
nommé la remette en service depuis sa page
([raspberry-pi.md](raspberry-pi.md#36-sous-systemd--signe-de-vie-redémarrage-hors-service)).

> Arrêter la console **pendant une séance** n'envoie pas sa fin sur le
> moment (section 4). Terminer la séance à la console avant d'arrêter.
> Sinon, la console de ce dépôt envoie cette fin à son démarrage suivant
> (ANH-129), et Convex marque « interrompue, fin inconnue » une séance dont
> il n'a plus de nouvelles depuis 10 min (ANH-216,
> [convex.md](convex.md#7-tâche-planifiée)) ; ce marquage est en production
> depuis le redéploiement du 29 octobre 2026.

### 7.7 Un seul chemin

Il n'y a plus d'installation sans Docker ni de fichier Compose : un seul chemin
est maintenu, l'image lancée par systemd. Les raisons et ce qui reste à faire
(image publiée et signée par la CI) sont dans
[pi-image.md](pi-image.md#1-le-choix--une-image-docker-lancée-par-systemd).

---

## 8. Reste à faire

| Quoi | Bloqué par |
|---|---|
| Relire [guides/guide-tableau-de-bord.md](guides/guide-tableau-de-bord.md) ligne à ligne contre les vrais écrans, et corriger les défauts du §9.4 (textes en anglais…) | Rien. |
| Soumettre les formulaires depuis le navigateur, dans les trois rôles ; en faire des tests automatiques (ANH-83) | Rien. |
| Comprendre pourquoi l'ECG simulé de la console perd la confirmation quand le bras tourne (section 4) | Rien. |
| Faire la première release réelle par la pipeline : tags, Convex en production, puis le site et la simulation | Une décision (section 3.3), et ce qui reste à la main avant elle (section 5.5, étape 7). |
| Lancer une première fois la pipeline de release, à blanc | Sa présence sur `main` : la première release fusionnée (section 5.5, étape 5). |
| Rendre les boutons et la pipeline utilisables : environnements GitHub, secrets (dont `CONVEX_DEPLOY_KEY`), variables de serveur en type « Secret », fichiers sur `main` | Le chef de projet (section 5.5, étapes 1 à 3 et 5 ; l'étape 4, la protection de `main`, est faite depuis le 7 octobre 2026). |
| Mettre les machines à jour à distance : l'étape 6 de la pipeline ne fait aujourd'hui que dire comment le faire à la main | ANH-116, ANH-168 à ANH-171. |
| Donner aux préversions Vercel les valeurs de développement, puis retirer du bouton de préversion le champ d'accord | Un réglage dans Vercel, puis une PR (section 5.5, étape 6). |
| Rejouer avec une vraie console l'arrêt pendant une séance (section 4) : fin envoyée au démarrage suivant, ou séance marquée « interrompue, fin inconnue » après 10 min | Une console en service avec une clé valide. Au redéploiement du 29 octobre 2026, la migration a écarté la valeur réversible de la seule machine de la production, qui n'avait donc plus de clé valide ([section 3.1](#31-vers-le-développement), [secrets.md, 3.1](secrets.md#31-clé-de-la-machine)). Le correctif est en production côté Convex depuis le 29 octobre 2026. |
| Premier démarrage sur un vrai Pi, avec le variateur et le BITalino | Le matériel. La marche à suivre est dans [pi-image.md](pi-image.md#6-installer-un-vrai-raspberry-pi). |
| Lancer une première fois chaque bouton, la préversion de la simulation d'abord | Les réglages de la section 5.5 : aucun des deux workflows n'a encore tourné. |
