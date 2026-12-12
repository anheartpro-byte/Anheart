# Le Raspberry Pi : la console locale et la chaîne de sécurité

Ce document décrit le code Python de `raspberry-pi/` : ce que fait chaque
module, la boucle de contrôle, le superviseur de sécurité et toutes ses règles,
la gestion des défauts du variateur, la synchronisation avec le tableau de bord,
les capteurs, la caméra, la configuration, le contrat de code et
l'enregistrement de séance sur disque (la boîte noire locale).

Tout ce qui suit est tiré du code. Les termes techniques (LFT, ETA, LFRD, ttO,
STO, CiA402, latch…) sont définis dans le [glossaire](glossaire.md). L'usage de
la page web est décrit dans [console-locale.md](console-locale.md), la synthèse
des garanties dans [securite.md](securite.md), le côté Convex dans
[convex.md](convex.md) et les tests dans [framework-de-test.md](framework-de-test.md).

> **État réel, à lire d'abord.** Tout ce qui est décrit ici a été exercé en
> simulation (variateur simulé, BITalino simulé, physiologie simulée) et par les
> tests automatiques. Le variateur réel a été **lu** au banc (adresse Modbus 248,
> décalage de registres 0, rapport 49,79 compté à la main). **Aucune séance avec
> une personne à bord n'a eu lieu.** Le `Dockerfile` et le service systemd
> (`scripts/anheart.service`, qui lance cette image) démarrent la console
> `src.local_panel` ; l'installation est exécutée en CI, en simulation,
> **jamais sur un vrai Pi**. Procédure : [pi-image.md](pi-image.md) et
> [deploiement.md](deploiement.md#7-le-raspberry-pi).

## Sommaire

1. [Un seul programme](#1-un-seul-programme)
2. [Les modules](#2-les-modules)
3. [La boucle de contrôle](#3-la-boucle-de-contrôle)
4. [Les séances : manuelle et programmée](#4-les-séances--manuelle-et-programmée)
5. [Le superviseur de sécurité](#5-le-superviseur-de-sécurité)
6. [Les défauts du variateur (table LFT)](#6-les-défauts-du-variateur-table-lft)
7. [Ce qui se passe physiquement à l'arrêt](#7-ce-qui-se-passe-physiquement-à-larrêt)
8. [La synchronisation avec le tableau de bord](#8-la-synchronisation-avec-le-tableau-de-bord)
9. [Les capteurs BITalino](#9-les-capteurs-bitalino)
10. [La caméra (présence)](#10-la-caméra-présence)
11. [L'âge minimum du passager](#11-lâge-minimum-du-passager)
12. [La configuration (`.env`)](#12-la-configuration-env)
13. [Le contrat de code strict et la gate](#13-le-contrat-de-code-strict-et-la-gate)
14. [Versions et compatibilité](#14-versions-et-compatibilité)
15. [L'enregistrement de séance (boîte noire locale)](#15-lenregistrement-de-séance-boîte-noire-locale)

---

## 1. Un seul programme

| Commande | Programme | Rôle | État |
|---|---|---|---|
| `python -m src.local_panel` | la **console locale** | pilote le variateur, lit le BITalino, sert la page web de l'opérateur, applique la sécurité, se synchronise avec Convex | entrée du `Dockerfile`, dont `scripts/anheart.service` lance l'image ; également lançable à la main |

C'est la seule entrée du dossier : l'ancien enregistreur ECG et ses modules
(tampon SQLite, client Convex d'origine) ont été retirés. La console lit ses clés
dans `raspberry-pi/.env` (voir [section 12](#12-la-configuration-env)) : elle
charge ce fichier quel que soit le dossier courant, puis les variables du
processus **remplacent** celles du fichier (`load_environment` dans
`src/local_panel.py`).

---

## 2. Les modules

Le tableau suit l'ordre du flux : du fil de cuivre vers la décision.
« Porte 100 % » signifie que le module est sous la gate de couverture à 100 % des
branches (liste `[tool.coverage.report] include` de `raspberry-pi/pyproject.toml`).

### 2.1 Fondations

| Module | Rôle | Garanties |
|---|---|---|
| `src/units.py` | Types d'unités (`NewType`) : `Bpm`, `MotorRpm`, `OutputRpm`, `Seconds`, `Monotonic`, `Hertz`, `Amperes`, `GLoad`, `ResultantG`, `Metres`… et les conversions. | Une FC passée à la place d'une vitesse, ou des tr/min moteur confondus avec des tr/min de sortie (facteur 49,79), ne passent pas la vérification de types. Porte 100 %. |
| `src/result.py` | `Ok[T]`, `Err[E]`, `Result[T, E]`. | Les chemins moteur et sécurité renvoient des erreurs typées au lieu de lever des exceptions. Porte 100 %. |
| `src/clock.py` | Le seul module qui lit l'horloge (`RealClock`, `SimClock`, `ManualClock`). | Aucun autre module de `src/` n'appelle `time.monotonic()` ou `time.time()` (test par recherche de texte, `tests/test_clock.py`). Une séance de 30 min se simule en quelques secondes. Porte 100 %. |
| `src/wall_clock.py` | Dit si l'horloge murale est tenue par un service de temps, et avec quelle erreur : l'état que le noyau publie (`adjtimex`, lu sans rien changer), la dernière lecture gardée en mémoire (`WallClockWatch`), les mots montrés à l'opérateur. | L'horloge murale date et ne décide de rien d'autre : aucune durée n'en dépend. Lue par une tâche à elle, jamais dans le tic ; une lecture qui échoue donne une horloge « non vérifiée », jamais une exception. Voir [12.4](#124-lhorloge-murale-et-le-journal-de-la-console). Porte 100 %. |
| `src/log_format.py` | La forme des lignes que la console écrit dans son journal : un objet JSON par ligne, champ `event`. | Une ligne par message, même avec un retour à la ligne ou une trace d'erreur. Ce que les lignes ne doivent pas porter est tenu par `tests/test_log_format.py`. |
| `src/geometry.py` | `MachineGeometry` : rayon (sans défaut) et rapport (49,79 par défaut). Toute vitesse et tout g passent par là. | Un seul endroit convertit tr/min moteur ↔ tr/min de sortie ↔ Hz ↔ g. Porte 100 %. |
| `src/local_config.py` | Lit et valide les clés `.env` de la console. | Signale **toutes** les erreurs d'un coup au démarrage. `ARM_RADIUS_M` n'a pas de défaut. Porte 100 %. |
| `src/medical.py` | Les paramètres médicaux : lit une fois `config/medical_parameters.json`, en fait des types (`MedicalParameters`) et vérifie sa signature Ed25519 avec `config/medical.pub` (seul module de la console qui importe `cryptography`). | Aucune valeur médicale n'est écrite ailleurs dans le code de la console. Signature absente ou invalide : la console démarre en mode banc seulement ; fichier illisible : elle ne démarre pas ([12.6](#126-les-paramètres-médicaux-signés-anh-139)). Porte 100 %. |

### 2.2 Le variateur (`src/motor/`)

| Module | Rôle | Garanties |
|---|---|---|
| `motor/drive.py` | Le « contrat » du variateur, sans aucun accès au fil : états CiA402 (`DriveState`), mots de commande (`ControlWord` : `SHUTDOWN`=6, `SWITCH_ON`=7, `ENABLE_OPERATION`=15, `FAULT_RESET`=128), table des défauts (`DriveFault`, `LFT_FAULT_CODES`), carte des registres (`RegisterMap`), lecture des limites (`check_limits`). | Le décodage du mot d'état ETA ne lève jamais d'exception ; le bit de défaut est testé en premier. `check_limits` refuse d'armer si LSP ≠ 0 Hz, si HSP > tFr, ou si HSP > 50,0 Hz (`DEFAULT_MAX_MOTOR_HZ`). Porte 100 %. |
| `motor/atv320.py` | Le pilote Modbus RTU réel (seul module qui importe `pymodbus` et `serial`). | Un seul échange à la fois (RS-485 en semi-duplex). Aucun appel bloquant sur la boucle (exécuteur à un seul fil). Chaque écriture de vitesse est relue. `close()` met LFRD à 0, attend l'arrêt mesuré (RFRD), puis seulement écrit 7 puis 6. Après 3 échanges ratés d'affilée (`DEFAULT_FAILURE_THRESHOLD`), il cesse d'écrire. Porte 100 %. |
| `motor/ftdi_link.py` | Le câble Schneider USB-RS485 via `pyftdi` (macOS n'en crée pas de `/dev/cu.*`). URL : `ftdi://schneider:rs485/1`. | Seul module qui importe `pyftdi`/`usb`. Porte 100 %. |
| `motor/simulated.py` | Un ATV320 simulé : machine d'états CiA402 stricte, rampes, roue libre, chien de garde ttO. | Refuse un mot hors séquence. Rampe d'accélération 10 s pour 1380 tr/min, roue libre en `exp(-dt/20 s)`, ttO de 3 s (valeurs de modèle, pas des mesures). Porte 100 %. |

#### Retour du relais de sécurité et STO

`motor/sto.py` expose `StoSource.latest(now)` : une lecture typée, immédiate,
sans accès au fil. `STO_SOURCE=none` donne `NOT_CONFIGURED`, `sim_ready` et
`sim_open` lisent une chaîne simulée initialement fermée ou ouverte, et
`drive_input` lit le retour du relais sur l'entrée `STO_DRIVE_INPUT=LI1..LI6`.
Les états sont `READY` (contact fermé, couple permis), `OPEN` (contact
ouvert, couple coupé), `UNKNOWN` (jamais lu, lecture échouée ou trop ancienne),
`NOT_CONFIGURED` (aucune source configurée) et `BRIDGED` (chaîne déclarée
pontée par une personne, `STO_SOURCE=bridged_declared`, voir plus bas : aucune
lecture). Seul `READY` atteste la disponibilité de la chaîne ; aucun état ne
prouve l'immobilité de l'arbre.

**Le banc réel ne peut plus armer avant le câblage, et c'est voulu.** Avec
`MOTOR_BACKEND=serial`, `STO_SOURCE` vaut `none` par défaut et les valeurs
`sim_*` sont refusées au démarrage. La console démarre et affiche la chaîne
`non configuree (none)`, mais elle refuse tout départ et tout acquittement de
verdict, avec la raison STO, tant qu'une source réelle n'est pas câblée,
configurée et prête (`drive_input` et une lecture `READY`). Le banc actuel, dont
le pont STO est en place, ne peut donc plus armer ni acquitter un verdict. C'est
la décision du responsable du projet du 22 octobre 2026 : aucune exemption banc,
parce que la lecture de la chaîne de sécurité est la condition de l'armement et
de l'acquittement. Une exemption laisserait commander un variateur réel sans
chaîne observée. Le banc redevient utilisable une fois la chaîne câblée, le pont
retiré et `STO_SOURCE=drive_input` configuré avec son entrée. Depuis le 29 octobre
2026, une exception déclarée, jamais par défaut, permet des séances de banc sans
personne à bord avec le pont en place : `STO_SOURCE=bridged_declared`, ci-dessous.

#### Banc déclaré ponté : `bridged_declared` (ANH-92)

Décision du responsable du projet du 29 octobre 2026 : les premières séances
réelles se font capsule vide ou lestée, l'équipe à côté de la machine, sans arrêt
d'urgence câblé sur l'entrée STO ; l'arrêt d'urgence est la coupure de la prise
secteur. Cette valeur le déclare, honnêtement, et ne permet que cela.

* **Configuration.** `STO_SOURCE=bridged_declared`, jamais par défaut (le défaut
  reste `none` avec `serial` et `sim_ready` avec `sim`). Acceptée seulement avec
  `MOTOR_BACKEND=serial` ; refusée au démarrage avec `sim`
  (`bridged_declared interdit avec MOTOR_BACKEND=sim`), comme `sim_*` l'est avec
  `serial`. `STO_DRIVE_INPUT` est refusée avec elle. Le contrôle d'installation
  (`scripts/pi/preflight.sh`) l'avertit avec `serial` et échoue avec `sim`.
* **Aucune lecture.** La source (`BridgedDeclaredStoSource`) rend toujours
  `BRIDGED`, sans instant de lecture : aucune tâche de sondage, aucun registre
  lu, le budget du lien est inchangé. `BRIDGED` n'est jamais `READY`.
* **Banc seulement.** Seule une séance manuelle de banc arme. Tout programme,
  toute séance manuelle avec personne à bord, et tout contrôle qui ne dit pas qui
  est à bord, sont refusés. Quand les contrôles précédents passent, le refus porte
  la raison nommée
  `chaine STO pontee (declaree), aucun arret d'urgence materiel : seule une seance manuelle de banc, capsule vide ou lestee, aucune personne a bord, peut demarrer`
  (code `sto_bridged_bench_only` sur la console) ; un contrôle antérieur peut
  refuser d'abord avec son propre code (par exemple 403 quand la configuration
  désactive les programmes ou la personne à bord, 412 `estop_unattested` sans
  déclaration de banc, 409 `verdict_latched` sous un verdict verrouillé) : le
  départ est refusé dans tous les cas. Ce refus vaut sur chaque chemin : la
  surface, les portes du runtime et sa nouvelle vérification après la lecture du
  variateur ; y compris avec des paramètres médicaux signés, `PROGRAMS_ENABLED`
  et `OCCUPANCY_OCCUPIED_ENABLED`. Un programme lancé depuis le tableau de bord
  est refusé avant tout envoi à `training/start`, avec sa propre raison, donnée
  avant les contrôles de départ de la console (attestation, verdict verrouillé,
  demande en attente), qui ne la lèveraient pas :
  `STO ponte : programme lance depuis le site refuse, seule une seance de banc lestee peut etre lancee du site`.
  Une séance de banc lestée lancée du site (contrat 1.9, ANH-250) n'a personne
  à bord : elle passe les contrôles d'un départ de banc à la console, sous le
  pont comme sous une source STO réelle, après la confirmation physique de
  l'opérateur et son attestation
  ([procédure ci-dessous](#séance-de-banc-lestée-lancée-du-site-anh-250)).
* **Attestation de banc.** À chaque démarrage de la console, une personne nommée
  atteste, à la place des deux cases d'ANH-92 qui seraient fausses ici :
  `le STO est ponte, aucun arret d'urgence materiel ; l'arret d'urgence est la coupure de la prise secteur ; capsule vide ou lestee, aucune personne a bord ; personne dans le rayon du bras pendant la rotation`.
  Le texte est enregistré et écrit mot pour mot dans le journal. La route
  d'attestation refuse les deux cases d'ANH-92 sous cette valeur, et la
  confirmation de banc sous toutes les autres ([console-locale.md, section 11](console-locale.md#11-page--securite-)).
  Tant qu'elle n'est pas faite, un départ est refusé avec des mots qui ne parlent
  d'aucun arrêt d'urgence câblé : 412 `estop_unattested`,
  `nobody has attested the bench declaration this boot: …` ; dans les événements,
  `demarrage refuse : declaration de banc non attestee depuis le demarrage de la console`.
* **Règles.** Toutes restent actives : verdicts, FREEZE, RAMP_DOWN, E-STOP de
  l'écran, chien de garde, `drive_precommanded`, `comms_lost` et `sto_open` déduit
  du mot d'état (`SWITCH_ON_DISABLED` pendant que la console tient l'ordre de
  marche). Une prise coupée puis rebranchée laisse, selon ce que la console a vu
  pendant la coupure, `sto_open`, un défaut du variateur, ou `comms_lost` /
  `go_silent`, qui ne s'acquitte pas
  ([procédure de banc, étape 9](#procédure-de-banc-sous-bridged_declared)). Seule
  `sto_unreadable` n'a pas d'objet : aucune lecture n'est attendue. L'acquittement se fait par
  son nom, ses autres conditions inchangées ; la condition « lecture `READY`
  postérieure » y est remplacée par « la valeur déclarée est toujours active ».
  Après un verrou, un nouveau départ reste nécessaire. Le heartbeat et le contrat
  avec le tableau de bord ne changent pas : l'état est dans l'instantané local
  (`state` `bridged`, `source` `bridged_declared`).
* **Enregistrement.** Le manifeste de chaque enregistrement porte
  `sto_source: "bridged_declared"`, et le document de la configuration
  appliquée aussi ([15.2](#152-aucune-écriture-dans-la-boucle)) : une séance
  faite sous le pont le dit elle-même, déposée sur le site comme sur la carte
  du Pi. Son événement `confirm_estop_wiring` est alors l'attestation de banc
  ci-dessus, pas celle d'un coup de poing câblé
  ([enregistrement.md](enregistrement.md#manifeste)). Le dépôt Convex doit
  accepter ce champ avant que l'image du Pi l'écrive
  ([convex.md](convex.md#source-sto-dans-le-manifeste-anh-92)).
* **Réalité physique.** Couper la prise secteur coupe le variateur : le couple
  disparaît d'un coup et le bras part en roue libre, sans frein. Le modèle du
  variateur simulé donne **144,6 s** depuis 1380 tr/min moteur jusqu'à moins de
  1 tr/min moteur, et encore 69 tr/min moteur une minute après la coupure
  (`tests/test_bridged_coast.py`). Source : la constante `tau_coast` = 20 s de
  `motor/simulated.py`, loi `exp(-t / 20 s)`, soit 20 × ln(1380) = 144,6 s ; c'est
  une valeur de modèle provisoire : la roue libre réelle de la machine n'a jamais
  été mesurée et peut être plus longue. Rester hors du rayon du bras jusqu'à
  l'arrêt complet, arbre immobile constaté de visu : une consigne à zéro ou un
  variateur éteint ne disent pas que le bras s'est arrêté.

Tests : `tests/test_sto_bridged.py` (configuration, aucune lecture, refus sur
chaque chemin, attestation, instantané, règles et acquittement),
`tests/test_preflight_script.py`, `tests/test_bridged_coast.py`,
`tests/web/panel_sto_bridged.test.mjs` (page).

Prérequis matériels : retirer le pont STO et câbler la chaîne de sécurité
indépendante du Pi ; câbler un contact de retour du relais de sécurité sur
une entrée logique libre, non affectée à une autre fonction du variateur.
Le retour est actif haut : 1 signifie prêt, 0 signifie ouvert, y compris
sur un fil coupé. Aucune inversion logicielle n'est configurable. Les
interrupteurs SW1/SW2 et le commun des entrées doivent suivre le manuel
d'installation de l'ATV320 et le câblage retenu par l'électricien.

Le registre logique 5202 porte LI1 en bit 0 jusqu'à LI6 en bit 5, selon
les FAQ Schneider [FA245502](https://www.se.com/us/en/faqs/FA245502/) et
[FA320881](https://www.se.com/uk/en/faqs/FA320881/). Le décalage configuré
dans `RegisterMap` est appliqué une seule fois.

**Un seul maître sur le câble (MEN-14).** La lecture du registre 5202 passe
exclusivement par le lien variateur existant : la même instance `ATV320Drive`
que le runtime, avec son verrou, sa file de requêtes, son exécuteur et son
comptage des échecs, jamais par une seconde connexion série. `build_sto` donne
à la source `AuxiliaryRegisterReads`, qui appelle
`ATV320Drive.read_auxiliary_register`. Une lecture STO en échec affecte donc
la santé du même lien série, comme toute autre lecture. Avec le variateur
simulé, la source lit le même `SimulatedDrive` que le runtime. Test :
`tests/test_sto_single_master.py` (une seule ouverture du port, une seule
instance, toutes les transactions 5202 sur le même maître).

**Le tic garde le lien.** Le sondage tourne dans sa propre tâche asyncio,
hors du tic, et part juste après un tic terminé : au plus une lecture par
`STO_POLL_PERIOD` (0,5 s), donc en pratique après un tic sur trois (0,6 s),
et seulement avec la permission d'un tic terminé. Aucune lecture ne part
pendant un tic. La garde n'accepte la lecture que si son budget de lien se
termine avant l'instant prévu du tic suivant (début du tic terminé plus
`CONTROL_PERIOD`) ; sinon la lecture n'est pas tentée, elle est comptée
(`LocalPanel.sto_window_misses`) et attend la permission du tic suivant. Une
lecture sautée n'est ni une réussite ni une tentative : elle ne touche ni
l'instant de la dernière réussite ni `read_unresolved`. Le budget dépend du
port : `AUXILIARY_READ_BUDGET` = 0,05 s sur l'ATV320 (une lecture saine occupe
environ 13 ms sur le fil, 20 ms retenus ci-dessous, avec marge), 0 pour le
variateur simulé, dont les échanges ne suspendent pas. Si les tics occupent
toute la période, aucune lecture ne part : la lecture devient `UNKNOWN` au
bout de `STO_STALE_AFTER`, le départ est refusé au repos, et
`sto_unreadable / RAMP_DOWN` se verrouille en séance avec mouvement possible.
Mesures en temps virtuel, avec une latence par échange sous le budget, sur
le variateur simulé et sur le faux bus de l'ATV320 : les instants de toutes
les écritures de commande sont identiques avec et sans
`STO_SOURCE=drive_input` (`tests/test_sto_scheduling.py`).

**Aucune lecture pendant un arrêt.** La garde refuse aussi toute lecture
quand un arrêt est en cours ou demandé, pour que les écritures d'arrêt
gardent le lien. Un arrêt est en cours
(`TrainingRuntime.stop_in_progress`) pendant une fin de séance tant que la
consigne descend ou que l'ordre de marche est tenu (STOP à la console ou
depuis le site, verdict d'arrêt, limite de la séance manuelle, dépassement de
durée, immobilité, E-STOP) ; pendant un verdict qui arrête une séance en
cours (RAMP_DOWN, QUICK_STOP, GO_SILENT, ce dernier coupant déjà tout
trafic) ; pendant la descente vers zéro qu'un FREEZE conduit pour un arrêt
demandé (`_stop_under_freeze` : STOP, fin commencée, cible 0, ou programme
entré dans sa phase COOLDOWN sous un FREEZE), tant que la consigne n'est pas
nulle ; pendant la descente vers une cible manuelle de zéro ; et tant que
l'ordre de marche est tenu hors séance (variateur trouvé en marche). Il est
demandé, dans tous les états, même au repos, quand un E-STOP de l'écran
attend le tic qui le prend (`ControlSurface.estop_pending`, de la demande
jusqu'à ce tic, qui écrit le zéro) ; et, en séance, quand une fin ou une
cible de zéro attend dans la boîte aux lettres, ou quand un verdict de la
caméra n'a pas encore atteint le runtime. Le verrou d'arrêt d'urgence du
superviseur n'entre pas dans la garde : il tient jusqu'à l'acquittement, qui
exige lui-même une lecture `READY`. REDUCE n'est pas un arrêt, ni un FREEZE
qui tient une vitesse : la séance continue de réguler sous eux (FREEZE tient
la vitesse, REDUCE la baisse), la lecture continue donc aussi et reste
`READY`, un acquittement sous un REDUCE n'est pas refusé pour une lecture
vieillie, et une chaîne qui s'ouvre sous un REDUCE verrouille `sto_open` au
tic qui juge la lecture ouverte, comme hors REDUCE. La descente planifiée d'un
programme, sans verdict (phases COOLDOWN puis RECOVERY, consigne non nulle),
n'est pas non plus un arrêt : le régulateur la conduit, c'est de la
régulation, et la lecture continue (décision du 25 octobre 2026). La
fermeture de la console, `GO_SILENT` et la libération du lien coupaient déjà
toute lecture.
Il n'existe pas de bouton d'arrêt dans la capsule ([securite.md](securite.md)) :
un tel bouton entrera dans cette liste. Le temps retenu n'est pas compté contre
la fraîcheur (section 5.3). Pendant l'arrêt, la carte passe à `inconnue` 2 s
après la dernière lecture. La fin de l'arrêt est le premier tic qui n'en
laisse plus en cours : consigne nulle et ordre de marche retiré à l'arrêt
mesuré, consigne nulle atteinte vers une cible 0 ou sous un FREEZE, ou
variateur qui signale un défaut (paragraphe suivant) ; la lecture reprend
juste après ce tic. Aucune de ces conditions ne reste vraie sans fin
pendant qu'un acquittement ou un réarmement est attendu : la consigne descend
à chaque tic ou le lien se perd (`comms_lost`, puis `GO_SILENT`, qui coupe de
toute façon les lectures) ; la marche tenue est retirée à l'arrêt mesuré, ou
l'escalade de `disable_refused` la retire ou passe en `GO_SILENT` ; un
variateur en défaut ne retient pas la lecture ; un E-STOP de
l'écran, une fin ou une cible 0 dans la boîte aux lettres et un verdict de la
caméra sont pris au tic suivant. Après un E-STOP au repos, la lecture reprend
dès le tic qui l'a pris. Sur l'ATV320, l'écriture d'urgence verrouille la santé du lien jusqu'à
ce que la console le rouvre au sondage de repos suivant : la première lecture
qui suit peut donc échouer (carte `inconnue`), puis la carte redevient `prete`
et l'acquittement reste possible. Tests :
`tests/test_sto_scheduling.py` (six catégories d'arrêt, variateur muet sur
5202 dès la demande, instants des écritures d'arrêt identiques à ceux d'une
séance sans lecture STO ; sous un REDUCE, lectures après les tics comme hors
REDUCE, lecture `READY`, instants des écritures inchangés et acquittement
accepté ; E-STOP de l'écran demandé au repos juste après un tic) et
`tests/test_sto_stop_guard.py` (dont un variateur en défaut avec un E-STOP de
l'écran, un `sto_open` ou un verdict du superviseur : lecture continue pendant
la roue libre puis à l'arrêt, acquittement puis réarmement acceptés).

**Un variateur en défaut ne retient pas la lecture.** Tant qu'un statut frais
montre le variateur en défaut (`FAULT`, ou la réaction de défaut pendant
laquelle l'arbre tourne encore), aucun arrêt n'est en cours pour la garde, à
toute vitesse et quelle que soit la consigne. La règle qui retient la lecture
sert à ne retarder aucune écriture d'arrêt ; un variateur en défaut n'accepte
que le réarmement, aucune écriture d'arrêt n'y agit, donc la lecture continue,
pendant sa roue libre comme à l'arrêt. Une chaîne qui s'ouvre pendant cette
roue libre est lue, et `sto_open` se verrouille au tic qui juge la première
lecture ouverte, sans attendre l'arrêt : 0,4 s après l'ouverture dans les
tests, où une lecture suit chaque tic, au plus 0,8 s avec une lecture tous les
trois tics. L'acquittement des autres verdicts, puis le réarmement, restent
possibles sans redémarrer la console. Une lecture déjà en vol quand un arrêt
est demandé garde le résiduel borné décrit plus bas.

**Une ouverture que la lecture ne montre pas n'échappe pas au verrou.**
Pendant un arrêt, la chaîne n'est pas lue. Hors arrêt, une lecture tous les
trois tics (0,6 s) manque une ouverture plus courte que cet intervalle, et le
contact de retour du relais ne montre pas une coupure entre la sortie du
relais et la borne STO du variateur, quelle qu'en soit la durée. Deux preuves
complètent la lecture, et l'acquittement attend une lecture faite après
l'arrêt :

- **le mot d'état du variateur**, que chaque tic lit déjà (aucune trame
  ajoutée) : tant que la console tient l'ordre de marche, arrêt ou non, un
  statut frais `SWITCH_ON_DISABLED` signifie que le variateur a retiré son
  étage de sortie sans que la console l'ait commandé (bus continu non prêt ou
  STO ouvert). `sto_open / QUICK_STOP` se verrouille alors dans ce tic, avec
  un détail qui dit que l'ouverture est déduite de l'état du variateur, aucune
  lecture ne l'ayant montrée : au plus un tic (0,2 s) après l'ouverture,
  chaîne restée ouverte ou déjà refermée, en séance manuelle comme pendant un
  programme, et avant que `_settle` ne retire la marche, y compris quand un
  arrêt demandé depuis la dernière lecture se termine dans le tic même qui le
  prend. La consigne est nulle dans ce tic, une nouvelle cible est refusée, et
  tout départ attend l'acquittement nommé. Aucun mot de la console ne mène à
  cet état tant qu'elle tient la marche : l'armement finit en
  `OPERATION_ENABLED`, `_settle` et l'escalade finissent en
  `READY_TO_SWITCH_ON` et retirent la marche, l'E-STOP n'écrit que LFRD et
  `GO_SILENT` ne lit plus rien. Le statut lu par l'inspection d'un départ,
  avant l'armement, n'est pas jugé : un variateur juste mis sous tension
  montre `SWITCH_ON_DISABLED` jusqu'à son armement, et seul un statut lu après
  le départ compte. Le réarmement d'un défaut, lui, mène à
  `SWITCH_ON_DISABLED`, et la marche reste tenue quand sa réponse est perdue ;
  un variateur qui réarmerait seul son défaut y mènerait aussi. Un
  `SWITCH_ON_DISABLED` qui suit un statut `FAULT` (ou la réaction de défaut),
  ou une tentative de réarmement, notée avant son mot, n'est donc pas pris
  pour une ouverture. Si la chaîne est réellement ouverte dans ce cas, la
  lecture, qui continue sur un variateur en défaut, la voit : `sto_open`
  pendant la roue libre, et au repos un départ refusé, comme tout
  acquittement, tant que la lecture n'est pas `READY`. Cette exclusion vaut
  jusqu'au prochain armement réussi, ou jusqu'à ce qu'un tic lise un autre
  état : l'armement commence par inspecter un variateur hors défaut, et un
  `SWITCH_ON_DISABLED` lu ensuite sous sa marche ne suit aucun réarmement.
  Après un réarmement, que sa réponse soit perdue, qu'il soit confirmé ou
  fait au repos, une ouverture juste après l'armement suivant, ou une coupure
  entre le relais et la borne STO, se verrouille donc au premier tic qui lit
  l'état du variateur (`TrainingRuntime._deduce_sto_open`) ;
- **la mémoire de l'arrêt** : quand la lecture a été retenue alors qu'un
  mouvement était possible (un arrêt en cours tient toujours la marche ou une
  séance armée), la première lecture `OPEN` qui suit est jugée comme avec
  mouvement possible, même arbre immobile et marche retirée, et `sto_open` se
  verrouille. La mémoire ne s'efface qu'à une lecture `READY` réussie après le
  dernier tic qui a retenu les lectures. Elle couvre un variateur dont le mot
  d'état ne dirait rien d'une chaîne restée ouverte. Une inspection au repos
  en échec, qui a pu envoyer une trame, suppose l'ordre de marche tenu et
  compte comme un arrêt : elle pose aussi cette mémoire, et une première
  lecture `OPEN` verrouille alors `sto_open` même au repos, machine garée, à
  acquitter une fois la lecture `READY` (sens prudent). Une chaîne ouverte puis
  refermée sans qu'aucune lecture ne la voie, pendant un arrêt ou hors arrêt
  plus brièvement que l'intervalle de lecture, n'est vue, elle, que par le
  mot d'état : un variateur réel qui ne passerait pas en `SWITCH_ON_DISABLED`
  la laisserait échapper au verrou, d'où l'étape 4 au banc ;
- **l'acquittement après un arrêt** : tout acquittement exige une lecture
  `READY` réussie après le dernier tic qui a retenu les lectures. Une lecture
  plus ancienne, même encore fraîche, est refusée comme `UNKNOWN`
  (`StoNotReady`) : un `sto_open` déduit ne s'acquitte pas sur la lecture
  d'avant l'arrêt, il faut attendre la première lecture `READY` après la fin
  de l'arrêt. De même, un `sto_open`, lu ou déduit, ne s'acquitte que sur une
  lecture `READY` réussie après l'instant de son verrou, même quand l'arrêt
  finit dans le tic du verrou (arbre déjà immobile, juste après l'armement)
  sans avoir retenu de lecture : la lecture d'avant l'ouverture est refusée
  comme `UNKNOWN`. Une chaîne simulée, lue à l'instant demandé, n'est pas
  concernée ; sans arrêt qui ait retenu la lecture ni `sto_open` verrouillé,
  rien ne change.

**Deux cas où l'ouverture n'est pas nommée `sto_open`.** À sévérité égale, le
premier verrou du runtime garde son nom et son instant : une ouverture pendant
un arrêt déjà verrouillé QUICK_STOP par le runtime (variateur trouvé en
marche, `drive_precommanded`, ou armement non confirmé, `enable_unconfirmed`)
laisse ce verrou, qui refuse tout départ, et son acquittement nommé exige la
lecture `READY` postérieure à l'arrêt. Pendant la roue libre d'un variateur en
défaut, le variateur garde `FAULT` et son mot ne montre pas l'ouverture : la
lecture, qui continue, la voit si elle dure plus que l'intervalle de lecture ;
une ouverture plus courte n'est pas vue, et le verrou `drive_fault` tient
(acquittement nommé, réarmement, puis nouveau départ sur une chaîne `READY`).

Tests : `tests/test_sto_open_during_stop.py` (STOP à la console et depuis le
site, limite de la séance manuelle, descente vers une cible 0, verdict
RAMP_DOWN ; chaîne restée ouverte ou refermée avant l'arrêt mesuré : verrou au
tic qui suit l'ouverture, aucune lecture pendant l'arrêt, écritures d'arrêt
identiques à celles d'une chaîne lue à l'instant, départ refusé jusqu'à
l'acquittement nommé, lui-même refusé tant que la lecture n'est pas `READY` ;
nouvelle cible refusée après une ouverture pendant la descente ; défaut
variateur : ouverture pendant la roue libre, refermée ou non, lue et
verrouillée avant l'arrêt ; réarmement dont la réponse est perdue : aucun
`sto_open` ; aucun `sto_open` sur les chemins où la console retire elle-même
la marche ou se tait, ni à l'armement dont la première lecture d'état est
perdue ; hors arrêt, verrou par le mot d'état avant toute lecture),
`tests/test_sto_open_unread.py` (ouverture de 0,1 s hors arrêt, en séance
manuelle et pendant un programme, en WARMUP et en HOLD, avec `drive_input` et
`sim_ready` : verrou au tic suivant, consigne nulle, nouvelle cible refusée,
départ refusé jusqu'à l'acquittement nommé ; descente sous un FREEZE : aucune
lecture, écritures aux mêmes instants, ouverture verrouillée par le mot
d'état ; descente d'un programme sans verdict : lecture continue),
`tests/test_sto_reset_memory.py` (réarmement dont la réponse est perdue,
confirmé ou fait au repos, puis ouverture de 0,1 s juste après l'armement
suivant : verrou au premier tic, départ refusé jusqu'à l'acquittement nommé ;
après un réarmement à réponse perdue, coupure entre le relais et la borne
STO, avant le départ ou juste après l'armement : verrou au premier tic,
lecture restée `READY` ; variateur qui réarme seul son défaut : aucun
`sto_open`, la lecture juge la chaîne ; ouverture déduite juste après
l'armement, arrêt fini dans le tic du verrou : acquittement refusé sur la
lecture d'avant l'ouverture, accepté sur la suivante, nouveau départ exigé),
`tests/test_sto_scheduling.py` (mêmes trames avec et sans la déduction, avec
et sans arrêt ; variateur dont le mot d'état ne montre pas la chaîne) et
`tests/test_sto_stop_guard.py` (mémoire de l'arrêt ; variateur en défaut).
La matrice de pannes de la simulation rejoue ces scènes avec la même lecture :
ses cas `sto_drive_input_*` (`simulation/failures.py`, décrits dans
`simulation/README.md`) lisent le registre 5202 du variateur simulé par
`DriveInputStoSource` et la garde de la console (`StoReadGate`), à la cadence
de sa tâche de sondage, et le juge refuse toute lecture pendant un arrêt.

**Le résiduel, borné.** Une lecture partie dans la fenêtre mais restée sans
réponse ne s'interrompt pas. Elle occupe le lien jusqu'à
`transaction_worst_case` (0,683 s sur la ligne par défaut, plus d'une période
de contrôle), puis pymodbus 3.7.4 ferme le port, que la transaction suivante
rouvre : sur `ftdi://`, la réouverture inclut `settle` (0,25 à 1,0 s). Les
écritures du tic suivant attendent d'autant, comme après un échange en échec
du tic lui-même, et l'échec compte dans la santé du lien. **Pire cas total**
pour ces écritures : le reste de la lecture, jusqu'à `transaction_worst_case`
(0,683 s), plus la réouverture, dont `settle` est borné par `SETTLE_BUDGET`
(1,0 s) sur `ftdi://`, soit **environ 1,7 s** ; sur un port série du système,
la réouverture n'a pas de `settle`. L'appel système qui ouvre le périphérique
n'est borné par aucun délai, comme après tout échange en échec. Ce sont des
bornes ; la mesure qui suit n'en est pas une. Mesuré sur le chemin
pymodbus avec une puce simulée et le délai série par défaut : lecture sans
réponse 0,21 s, puis keepalive suivant 0,26 s, réouverture comprise. Une telle
attente peut lever `loop_stall`. Elle survient au plus une fois par
`STO_POLL_PERIOD`, jamais avec deux lectures en vol.

**L'écart à l'invariant « une lecture STO ne retarde jamais une écriture
d'arrêt »** est ce cas exact : une lecture STO déjà en vol au moment où
l'arrêt est demandé, répondue ou non. Répondue dans son budget, elle finit
avant le tic suivant et ne retarde que les écritures d'arrêt faites hors du
tic (E-STOP de la caméra, fermeture de la console), du reste de la lecture :
quelques millisecondes, au plus `AUXILIARY_READ_BUDGET` (0,05 s). Répondue
au-delà de son budget, elle retarde le tic suivant d'autant. Restée sans
réponse, elle les retarde jusqu'au pire cas ci-dessus, environ 1,7 s plus
l'appel système qui ouvre le port, qu'aucun délai ne borne : c'est la même
nature que l'échec d'une transaction du tic lui-même. Il survient au plus une
fois par `STO_POLL_PERIOD`, et une seule fois par arrêt : l'arrêt n'attend que
la fin de cette lecture (et, sans réponse, la réouverture du port), puis
aucune lecture ne part avant la fin de l'arrêt (tests du faux bus). Un délai de réponse
propre à la lecture STO, borné pour finir avant le tic suivant, n'est pas
réalisable sans contournement : pymodbus 3.7.4 n'a qu'un délai
(`comm_params.timeout_connect`) pour toutes les transactions et ferme le port
après tout échange sans réponse (`transaction.py`, `_transact` et `execute`),
le port FTDI fixe son délai à l'ouverture et sa réouverture impose `settle`,
un transfert USB bloqué coûte jusqu'à `USB_STALL_BOUND` (0,1 s), et une
seconde connexion est exclue (MEN-14). Une réponse tardive n'est jamais prise
pour celle de la transaction suivante : le port est rouvert et vidé, et
pymodbus jette les octets en attente avant chaque envoi
(`tests/test_sto_exchange_log.py`).

**Hors du journal des échanges.** Les lectures STO ne sont pas ajoutées au
journal des échanges du pilote (`ExchangeLog`, alimenté par
`ATV320Drive._observe_exchange`), qui nourrit `drive_frames.jsonl` ; elles
comptent toujours dans la santé du lien. L'enregistrement d'une séance garde
ainsi exactement les transactions du chemin de commande, et le rejeu natif,
dont le runtime lit une chaîne simulée prête et ne demande jamais 5202, s'y
applique sans divergence. Conséquence pour la boîte noire : elle ne garde de
la chaîne STO que les verdicts `sto_open` et `sto_unreadable` ; ni les
lectures 5202 ni l'état lu n'y figurent (point de suivi). Seuls les octets de
ces trames restent visibles au niveau transport, en lignes `modbus_send` et
`modbus_receive_chunk` sans registre, quand `RECORD_DRIVE_SDK_FRAMES` les
demande, et le rejeu ignore ces lignes. Tests :
`tests/test_sto_exchange_log.py`, `simulation/tests/test_replay_modbus_sto.py`.

Budget technique à 19200 bauds, 8E1 : une requête de 8 octets, une réponse
de 7 octets et deux silences de 3,5 caractères occupent environ 13 ms ;
retenir 20 ms par lecture, comme pour les lectures du statut variateur, donne
environ 33 ms/s de trafic STO à une lecture toutes les 0,6 s, soit environ 3 %
du lien. Cela s'ajoute au budget du statut : quatre registres, environ 80 ms
sur les 200 ms d'un tic, ou 100 ms avec LFT en défaut, puis les écritures du
contrôle. `latest` ne consulte que la mémoire.
Une tentative échouée donne `UNKNOWN` immédiatement, avec le nom de la
variante d'erreur, sans recopier le texte libre de l'appareil. Une lecture
réussie âgée de plus de 2 s (`STO_STALE_AFTER`, quatre périodes techniques,
comme la fraîcheur du statut variateur) donne aussi `UNKNOWN`. Ces deux
constantes sont techniques et ne constituent pas des seuils médicaux.

En simulation, le variateur et la source partagent la même chaîne, y compris
avec `drive_input` qui lit alors le registre 5202 du variateur simulé.
L'ouverture coupe son couple immédiatement et l'arbre ralentit en roue libre ;
ETA indique `SWITCH_ON_DISABLED` (0x40). Les consignes restent acceptées
sans produire de couple. La refermeture laisse cet état jusqu'à une nouvelle
séquence complète 6, 7, 15. Si un défaut était déjà verrouillé, il garde
`FAULT` et son code LFT ; toute réaction en rampe passe en roue libre, et
le reset explicite existant reste nécessaire avant une nouvelle activation.
Ce comportement est le modèle retenu : la validation au banc de l'ATV320
réel reste à faire après câblage. Aucun essai matériel STO n'est attesté ici.

#### Procédure STO au banc après câblage : non faite

Cette procédure reste **non faite**. Elle ne vaut ni réception du câblage ni
validation matérielle ; consigner les mesures dans le tableau avant de conclure.

1. Faire vérifier par l'électricien le champignon normalement fermé sur
   P24 -> STO, le relais de sécurité, le retrait du pont STO et le contact de
   retour sur une entrée logique libre. Relever les positions SW1/SW2 et le
   commun des entrées selon le manuel d'installation et le schéma retenu.
   Garder la zone libre et personne à bord pour tous les essais.
2. Configurer `STO_SOURCE=drive_input` et `STO_DRIVE_INPUT=LIx`, avec l'entrée
   réellement câblée parmi LI1 à LI6. Relever le décalage Modbus, le ttO et sa
   réaction de perte de communication, qui doit arrêter le moteur en rampe.
   Redémarrer la console et conserver les valeurs avec la version logicielle.
3. Au repos, champignon relâché et relais prêt, vérifier `prete (drive_input)`
   dans la console. Relever le mot logique 5202 et le bit de LIx (LI1 = bit 0,
   LI6 = bit 5). Appuyer sur le champignon : le bit doit passer de 1 à 0 et la
   console à `ouverte (drive_input)`. Relâcher et vérifier le retour à 1/prête.
   Le décalage d'adresse doit être appliqué une seule fois.
4. Chaîne ouverte au repos, relever ETA brut et son état décodé. Le modèle, le
   retrait logiciel de la marche dans `_settle` et le verrou `sto_open` déduit
   du mot d'état (pendant un arrêt, et hors arrêt pour une ouverture que la
   lecture ne voit pas) supposent `SWITCH_ON_DISABLED` (0x40) : **à constater
   sur le variateur réel**. Consigner tout autre état et suspendre la
   validation jusqu'à explication. Relever aussi ETA brut et son état décodé
   quand la chaîne s'ouvre pendant un défaut du variateur (un défaut
   réarmable provoqué comme en 6.4, capsule vide), pendant la roue libre puis
   à l'arrêt : le modèle suppose que le variateur garde `FAULT`. S'il n'est
   pas `FAULT`, la lecture permise sur un variateur en défaut et l'exclusion
   après un défaut sont à revoir. Non fait.
5. Après attestation du câblage, demander un départ à basse vitesse, sans
   personne à bord. Appuyer sur le champignon : constater le couple coupé,
   l'arbre en roue libre, la référence logicielle à zéro et le verdict
   verrouillé `sto_open / quick_stop`. Relever ETA et le temps d'immobilisation.
   Après acquittement et nouveau départ, appuyer brièvement sur le champignon,
   moins de 0,6 s : `sto_open / quick_stop` doit se verrouiller au tic suivant
   l'appui, même si aucune lecture ne l'a vu ouvert.
6. Refermer la chaîne : vérifier qu'aucun mouvement ne reprend et qu'un départ
   reste refusé. Relever aussi CMD (attendu : 15 après `sto_open`) et ETA après
   refermeture : ETA doit rester `SWITCH_ON_DISABLED` avec cette valeur de CMD.
   Consigner tout autre état et suspendre la validation jusqu'à explication.
   Attendre l'arrêt mesuré, acquitter avec le nom de l'opérateur,
   vérifier que l'acquittement seul ne redémarre rien, puis demander un nouveau
   départ explicite et vérifier la séquence d'activation complète.
7. Essai « Pi débranché », toujours sans personne à bord : selon le montage
   de banc validé par l'électricien, établir un mouvement à basse vitesse puis
   débrancher le Pi. Actionner le champignon sans attendre le ttO ; constater
   la coupure du couple par la chaîne matérielle, indépendamment du Pi.
   Distinguer cette coupure de l'arrêt en rampe du ttO et relever les instants.
   Ce résultat reste à obtenir pour le critère EX-6a.
8. Vérifier sur le banc que les lectures Modbus, dont 5202, remettent le ttO
   à zéro. C'est le fondement de la garde du sondage : sans contrôle qui
   progresse, les lectures doivent cesser pour laisser expirer le ttO.
   Observer le trafic lors d'une suspension du seul contrôle, sondage actif :
   au plus une lecture STO déjà en vol peut aboutir, puis une nouvelle lecture
   peut partir dans la fenêtre qui suit le dernier tic terminé, jamais plus
   tard. Cela donne au plus deux trames STO après ce tic, puis plus aucune
   jusqu'au retour du contrôle. Vérifier ensuite l'expiration du ttO et SLF
   sans ordre STOP explicite. Relever les trames et les instants, y compris
   dans ce cas combiné.
9. En séance à basse vitesse, sans personne à bord, relever à l'analyseur
   de trames la durée d'un tic, celle d'une lecture 5202 et leurs instants :
   chaque lecture doit partir juste après un tic et finir avant le tic
   suivant, avec la marge de `AUXILIARY_READ_BUDGET` (0,05 s), et
   `sto_window_misses` ne doit pas croître en marche normale. Demander un
   STOP : aucune lecture 5202 jusqu'au retrait de l'ordre de marche.
   Consigner toute lecture qui chevauche un tic. Au STOP suivant, appuyer sur
   le champignon pendant la descente puis le relâcher avant l'arrêt mesuré :
   `sto_open / quick_stop` doit se verrouiller au tic suivant l'appui, sans
   lecture 5202, et l'acquittement doit être refusé jusqu'à la première
   lecture `prete` après l'arrêt.

| Essai | Date / opérateur / version | Valeurs ou observations | Conforme / écart |
|---|---|---|---|
| Câblage, pont retiré, LIx, SW1/SW2 | à remplir | à remplir | non fait |
| Configuration, décalage, ttO et réaction | à remplir | à remplir | non fait |
| 5202 et bit prêt puis ouvert au repos | à remplir | à remplir | non fait |
| ETA chaîne ouverte, au repos et pendant un défaut, état décodé | à remplir | à remplir | non fait |
| Ouverture à basse vitesse, verdict, couple, roue libre | à remplir | à remplir | non fait |
| Refermeture, acquittement nommé, nouveau départ | à remplir | à remplir | non fait |
| Pi débranché, coupure indépendante du couple | à remplir | à remplir | non fait |
| Lectures et ttO, contrôle suspendu, SLF | à remplir | à remplir | non fait |
| Fenêtre de lecture après le tic, aucune lecture pendant un STOP, champignon pendant un STOP | à remplir | à remplir | non fait |

#### Procédure de banc sous `bridged_declared`

Pour les séances de banc avec le pont STO en place. Aucune personne à bord, à
aucun moment ; aucun arrêt d'urgence matériel : l'arrêt qui ne dépend pas du
logiciel est la coupure de la prise secteur, dans les cas de l'étape 7. Aucun
essai matériel de cette procédure n'est consigné ici.

**Qui.** Un opérateur connecté à la console, qui atteste et pilote ; une seconde
personne nommée à la prise secteur du variateur, la main dessus pendant toute
rotation, qui ne quitte pas la prise des yeux ni la machine. Personne d'autre
près de la machine.

**Connexion (ANH-152).** L'essai du 21 et 22 novembre 2026 se fait sur une image
figée, antérieure à ANH-152 : on y écrit encore son nom dans les champs.
À partir de la séance de banc suivante, sur une image qui porte ANH-152,
chaque action de la console demande un opérateur connecté, et l'étape 3 bis
ci-dessous s'ajoute. STOP et E-STOP n'en demandent jamais : ils marchent sans
connexion, avec le seul jeton de l'appareil.

**Avant.**

1. Capsule vide, ou lestée sans personne (lest arrimé), bras et capsule
   vérifiés. Délimiter le rayon du bras ; personne dedans.
2. `.env` : `MOTOR_BACKEND=serial` et `STO_SOURCE=bridged_declared`, sans
   `STO_DRIVE_INPUT`. `sudo bash scripts/pi/preflight.sh` doit afficher
   l'avertissement `STO_SOURCE=bridged_declared: the STO is BRIDGED, ...` et
   aucun échec.
3. Démarrer la console. Sur toutes les pages, le bandeau rouge
   `STO PONTE : aucun arret d'urgence materiel` ; la carte « Chaine STO »
   affiche `pontee (declaree)`.

   3 bis. **Connexion.** La barre latérale doit dire `aucun operateur connecte`,
   pas `aucune liste d'operateurs recue` : la console doit tenir la liste
   signée de cette machine ([8.9](#89-la-liste-des-opérateurs-signée-anh-152) :
   amorçage d'une console neuve). Choisir son nom, taper son code, « Se
   connecter » ; la barre dit `connecte : <nom>`. Cinq codes faux de suite
   verrouillent l'opérateur 15 min, dix depuis un même appareil verrouillent
   cet appareil, vingt sur la console verrouillent toute connexion, redémarrage
   compris. La connexion se ferme
   après 30 min sans action : pendant un long palier, toucher
   « Rester connecte » (la barre passe en rouge sous 5 min). Si elle se ferme
   pendant une rotation, la présence de l'accompagnant n'est plus signalée :
   la consigne se fige à 60 s puis descend à 120 s (règle
   `attendant_absent`), ce qui est le côté sûr ; se reconnecter, puis acquitter.
4. Page Securite : cocher la seule confirmation de banc, enregistrer
   (l'attestation porte l'opérateur connecté). À refaire à chaque redémarrage
   de la console.
5. Vérifier que la personne à la prise l'atteint sans entrer dans le rayon.

**Pendant.**

6. Démarrer une séance manuelle de banc à la console (case BANC), ou
   confirmer à la console une séance de banc lestée lancée du site
   ([ci-dessous](#séance-de-banc-lestée-lancée-du-site-anh-250)), puis monter
   par paliers. Un programme proposé par le tableau de bord est refusé.
   Personne n'entre dans le rayon du bras.
7. Arrêt normal : STOP ou cible 0. En séance manuelle, STOP fait descendre la
   consigne aux limites de mouvement de la séance, pas sur la rampe du
   variateur : environ 107 s depuis 1380 tr/min moteur avec les limites livrées
   (sur le variateur simulé, consigne à zéro en 106,8 s et arbre lu à 0 après
   107,2 s :
   `test_a_stop_at_nameplate_speed_walks_the_arm_down_for_about_107_s`,
   `tests/test_sto_bridged.py` ; c'est la descente que compte aussi
   [console-locale.md, section 11](console-locale.md#11-page--securite-), 108 s
   depuis 1344 tr/min moteur avec la rampe de 4 s du variateur).
   Une vitesse qui baisse lentement après STOP est donc la descente prévue, pas
   une panne. STOP sert à une fin normale, pas à une urgence.
   Arrêt d'urgence : tant que la console répond, c'est l'E-STOP de l'écran :
   QUICK_STOP, consigne à zéro d'un coup, le variateur s'arrête sur sa rampe
   réglée, en quelques secondes (rampe de 3 à 4 s,
   [securite.md](securite.md)). La coupure de la prise secteur est l'arrêt qui
   ne dépend pas du logiciel : la faire si la console ne répond pas, si
   l'E-STOP n'est pas confirmé (bandeau `ARRET D'URGENCE NON CONFIRME`), si la
   vitesse mesurée ne baisse pas, ou si le logiciel se comporte anormalement
   (la vitesse monte ou ne suit pas la consigne). Elle laisse le bras en roue
   libre, sans frein : environ 145 s depuis la vitesse maximale selon le modèle
   simulé (la vraie durée n'est pas mesurée). Elle remplace toute descente en
   cours, E-STOP compris : ne pas couper pendant une descente qui fonctionne.
   Dans tous les cas, personne dans le rayon du bras jusqu'à l'arrêt complet,
   arbre immobile constaté (étape 8).

**Après.**

8. Attendre l'arrêt complet, arbre immobile constaté de visu, avant d'entrer
   dans le rayon ; ni la consigne à zéro ni l'écran éteint ne le prouvent.
9. Prise rebranchée : lire le verdict en cours (page Securite). Selon ce que la
   console a vu pendant la coupure, c'est l'un de ceux-ci, ou plusieurs à la
   suite (voir aussi l'essai 2 de la [section 6.4](#64-vérification-au-banc-de-trois-défauts-réels-procédure-prête-non-réalisée)) :
   * `sto_open` (variateur trouvé sans étage de sortie alors que la console
     tenait l'ordre de marche) : acquitter, connecté (l'acquittement porte
     l'opérateur), la cause écartée et personne dans le rayon ;
   * un défaut du variateur (`drive_fault`) : traiter le défaut (carte
     Variateur), puis acquitter, connecté ;
   * `comms_lost` / `go_silent` (le variateur ne répondait plus) : ce verdict
     ne s'acquitte pas. Arbre immobile constaté, relancer la console
     (`sudo systemctl restart anheart`), se reconnecter (un redémarrage ferme
     toutes les connexions, un verrouillage reste), refaire la déclaration de
     banc (elle ne vaut que pour un démarrage de la console), puis demander un
     nouveau départ.

   Dans tous les cas rien ne redémarre seul : un nouveau départ reste
   nécessaire.
10. Consigner date, opérateurs, version, vitesse maximale atteinte et, si la
    prise a été coupée en rotation, le temps jusqu'à l'arrêt mesuré au
    chronomètre : c'est la seule mesure de roue libre que ce banc peut donner.

#### Séance de banc lestée lancée du site (ANH-250)

Pour les premiers essais réels : capsule lestée d'un sac de sable d'environ
80 kg, aucune personne à bord, vitesse pilotée à la console. Le site prépare
la séance ; la machine ne tourne qu'après une confirmation physique à la
console. Rien de ce qui précède ne change : qui, avant, pendant, après, et
les deux arrêts (E-STOP de l'écran tant que la console répond, coupure de la
prise sinon). Aucun essai matériel de cette procédure n'est consigné ici.

1. **Lest.** Le sac est arrimé dans la capsule, sans jeu ; bras et capsule
   vérifiés. Personne dans le rayon du bras, et personne n'y entre jusqu'à
   l'arrêt complet, arbre immobile constaté. Sans frein, couper le secteur
   laisse le bras en roue libre : environ 145 s depuis la vitesse maximale
   selon le modèle de simulation, jamais mesuré.
2. **Console.** Image du Pi au contrat 1.9 ou plus (Convex est déployé avant
   elle). La console a envoyé au moins un heartbeat : le site refuse le
   lancement à une machine qui n'a pas annoncé 1.9 (`machine_contract_too_old`).
   Déclaration de banc (sous le pont) ou attestation de l'arrêt d'urgence
   câblé (sous une source STO réelle) faite à ce démarrage.
3. **Site.** Un admin ou un gestionnaire de la machine ouvre « Séance de banc
   lestée » sur la page de la machine ou dans « Mes machines », donne la masse
   (facultative, au plus 200 kg) et une note, et envoie. Un patient ne voit pas
   cette action ([tableau-de-bord.md](tableau-de-bord.md#56-séance-de-banc-lestée-anh-250)).
4. **Console, carte « Depart distant ».** Elle dit `BANC LESTE - personne a bord : NON`,
   la masse déclarée, la note et qui a lancé. L'opérateur, connecté à la
   console (étape 3 bis ci-dessus, sur une image qui porte ANH-152 ; sur
   l'image figée du 21 et 22 novembre, il écrit son nom), vérifie de visu le
   lest et le rayon du bras, coche
   `J'atteste : capsule lestee, aucune personne a bord, personne dans le rayon du bras`,
   puis appuie sur `Confirmer le depart du banc leste`. Sans la case, le bouton
   reste grisé et la console refuse (`bench_unattested`) : rien n'est envoyé.
5. **Départ.** La console demande `training/start`, puis arme une séance
   manuelle de banc, cible 0. L'enregistrement porte la masse (`ballast`) et
   l'événement `console: bench_attested: ...` sous l'identifiant du compte de
   l'opérateur connecté (avant ANH-152, l'alias du nom tapé) ; le site en
   montre le nom.
6. **Pendant.** Cible réglée à la console, par paliers ; règles et limites de
   mouvement actives, aucune règle cardiaque. Le site suit la séance en direct
   et peut demander l'arrêt : la consigne descend aux limites de mouvement
   (environ 107 s depuis 1380 tr/min moteur).
7. **Après.** Étapes 8 à 10 ci-dessus. Le site montre la séance « Banc lesté »
   avec sa masse dans l'historique et le rapport.

Avant l'étape 4, la page « Pre-vol » de la console
([4.2](#le-pré-vol-anh-142)) doit être sans rouge dans la colonne Banc : un
contrôle bloquant rouge (disque, variateur, attestation, verdict, contrat)
grise le bouton de confirmation et refuserait le départ. Un incident grave
ouvert n'y est qu'un avertissement (ANH-145).

Un lancement de banc refusé à la console (verdict à acquitter, console hors
service, caméra, attestation absente au démarrage, contrôle bloquant du
pré-vol au banc) n'arme rien et revient au
site comme séance échouée avec sa raison ; Convex le refuse aussi à l'armement
si son lanceur n'atteint plus la machine (`right_revoked_before_start`) ou si
une autre séance la tient (`machine_busy`).

### 2.3 Le BITalino et l'ECG

| Module | Rôle | Garanties |
|---|---|---|
| `src/bitalino_client.py` | Acquisition BITalino (seul module qui importe `bitalino`). | Échantillons horodatés et étiquetés, compteurs de pertes (trames, octets sautés, échantillons comblés, reconnexions). Porte 100 %. |
| `src/bitalino_rfcomm_macos.py` | Transport RFCOMM via IOBluetooth sur macOS (seul module qui importe pyobjc, chargé à la demande). Adresse `rfcomm:98-d3-91-fe-4e-9f`. | Une liaison muette apparaît comme perdue. Porte 100 %. |
| `src/signal_processing.py` | L'ancien traitement ECG (BioSPPy) qui calcule la FC de régulation, et la note de qualité qui autorise ce calcul. | Une FC n'est extraite que d'une fenêtre notée `good`. Une fenêtre qu'il ne peut pas juger (valeur non finie, moins d'une seconde, tableau qui n'est pas à une dimension, test du secteur impossible à cette fréquence d'échantillonnage ou refusé par le filtre) est notée `no_signal`, jamais `good` ; la FC devient alors « périmée » comme pour toute autre perte. Le journal ne reçoit pas une ligne par fenêtre : un avertissement avec la raison quand une suite de fenêtres non jugeables commence, un autre avec leur nombre quand elle est finie (25 fenêtres jugées d'affilée, soit 5 s). Porte 100 %. **Pas encore** sous la vérification stricte des types. |
| `src/ecg_pipeline.py` | La frontière typée entre ce traitement et le runtime (`EcgBridge`). | Une FC n'est transmise comme utilisable que si (1) BioSPPy la juge `good`, (2) le processeur indépendant `sensors/ecg.py` juge **la même fenêtre** `GOOD`, (3) les deux FC diffèrent de 5 bpm au plus (`AGREEMENT_BPM`), et la fenêtre est continue. Sinon : `NOISY` sans FC, et la FC devient « périmée ». Porte 100 %. |
| `src/dsp.py` | Filtres, pics, spectres pour tous les capteurs (seul module qui importe `scipy`). | Porte 100 %. |
| `src/sensors/*` | Un processeur par voie (ECG, EDA, SpO2, RESP, EMG, LUX), un concentrateur (`hub.py`) rafraîchi chaque seconde. | Surveillance seulement ; aucune mesure ne commande le moteur (voir [section 9](#9-les-capteurs-bitalino)). Porte 100 %. |

### 2.4 La séance et la sécurité (`src/training/`)

| Module | Rôle | Garanties |
|---|---|---|
| `training/types.py` | Vocabulaire commun : `Phase`, `SafetyAction`, `SafetyVerdict`, `Occupancy`, `RunMode`, `TelemetrySnapshot`, `SignalQuality`. | L'ordre des membres de `SafetyAction` **est** la règle de priorité (testé). Porte 100 %. |
| `training/plan.py` | Profils d'entraînement (`TrainingProfile`), magasin de profils (`ProfileStore`), programme résolu (`Program`), estimation de FC max (Tanaka `208 − 0,7 × âge`). | Un profil incohérent ne peut pas exister (19 contrôles, tous signalés d'un coup). Porte 100 %. |
| `training/hr_control.py` | La loi de commande : filtre de FC (`HeartRateTracker`) et PI (`HeartRateController`). | Propose seulement ; n'a aucune autorité sur la sécurité. Porte 100 %. |
| `training/motion.py` | Le profileur de mouvement anti-nausée : accélération angulaire et dérivée de g. | Toute consigne non urgente respecte les deux limites (tests de propriétés). Porte 100 %. |
| `training/tracking.py` | L'enveloppe de vitesse où l'arbre peut légitimement être (pour `tracking_error`). | Suiveur au tiers de la rampe du variateur relue à l'armement (`TRACKING_RAMP_MARGIN` = 3). Porte 100 %. |
| `training/safety.py` | Le superviseur de sécurité (`SafetySupervisor`) : 18 règles indépendantes. | Il ne voit jamais la demande de la loi de commande ; son verdict l'emporte toujours (voir [section 5](#5-le-superviseur-de-sécurité)). Porte 100 %. |
| `training/runtime.py` | `TrainingRuntime` : le tic, l'armement, les arrêts, l'acquittement, le réarmement de défaut. | Les verdicts décident de la consigne ; aucun réarmement automatique de défaut ; aucune reprise après un verdict verrouillé ; une consigne revenue à 0 en cours de séance sans que personne l'ait demandé termine la séance (voir [5.1](#51-principes)). Toute hausse d'un programme, premier pas compris, et toute montée manuelle avec personne à bord exigent une dernière lecture acceptée par le suiveur âgée de 2,5 s au plus (`RuntimeLimits.rise_reading_within`). En séance manuelle, une cible non nulle est refusée, et celle déjà saisie remise à 0, tant que quelque chose retient une montée sur un bras à l'arrêt : un verdict, la fréquence cardiaque d'une personne à bord, un premier pas que le variateur n'a pas confirmé ([4.3](#43-séance-manuelle)). Un arrêt demandé (STOP, arrêt venu du site, cible manuelle à 0) fait descendre la consigne même sous FREEZE, et la descente prévue d'un programme (à partir de sa phase COOLDOWN) y est suivie aussi ([section 7](#7-ce-qui-se-passe-physiquement-à-larrêt)). Porte 100 %. |

### 2.5 La console et ses liens

| Module | Rôle | Garanties |
|---|---|---|
| `src/local_panel.py` | La racine de composition : construit et relie runtime, variateur, BITalino, capteurs, caméra, page web et lien Convex sur **une** boucle asyncio. | À la sortie, `needs_stop_before_release` distingue le repos confirmé ou la liaison non acquise (libération sans écriture) d'une inspection acquise mais non confirmée ou d'un runtime sorti de IDLE (passage par `shutdown()`). Porte 100 %. |
| `src/control_surface.py` | La boîte aux lettres entre la page web et la boucle : **un seul** ordre à la fois, plus le dernier instantané de télémétrie. Chaque ordre accepté reçoit un identifiant, et son sort (pris, refusé, annulé par un STOP) est publié une fois, sous cet identifiant. | Aucun `await` (vérifié par test) ; l'E-STOP ne passe pas par la boîte aux lettres, il verrouille le superviseur tout de suite ; aucun ordre n'en remplace un autre en silence : un départ n'entre que dans une boîte vide au repos, et seul un STOP prend la place de ce qui attend, en le disant ; l'état ne redevient pas `idle` tant qu'un départ ou un arrêt accepté attend ; l'identifiant n'entre dans aucune décision. Table et courses dans [console-locale.md](console-locale.md#la-boîte-aux-lettres--une-demande-un-sort-et-la-console-le-dit), tenues par `tests/test_request_fates.py`. |
| `src/cloud_sync.py` | Le lien avec le tableau de bord Convex : battement de cœur, programmes, lancements et arrêts venus du site, et ce que chaque réponse du serveur veut dire pour ce qui a été envoyé. | Ne peut pas arrêter la machine en tombant en panne ; ne peut lancer aucune séance manuelle avec une personne à bord ni régler une vitesse, seulement soumettre, après la confirmation et l'attestation de l'opérateur, le départ manuel de banc d'une séance de banc lestée lancée du site (contrat 1.9) ; n'arme rien d'un serveur d'une autre majeure de contrat ; ne garde aucune file en mémoire ; cherche l'arrêt demandé du site par une tâche à part, qui n'attend derrière aucun envoi ; demande la liste des passagers par une autre tâche à part, que ni le battement de cœur ni l'interrogation des lancements n'attendent ; arrête une séance lancée du site dont le site n'a pas pris le départ. Porte 100 %. |
| `src/roster.py` | La liste des passagers que le tableau de bord donne à la machine : lecture de la réponse, liste tenue en mémoire, âge d'un passager à bord et FC max pour une séance programmée ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)). | Une réponse remplace la liste en entier ; sans réponse, la liste n'est plus proposée 15 min après sa réception ; une clé refusée la vide ; une valeur absente du site reste inconnue, jamais remplacée ; le nom n'est jamais écrit ni journalisé. Porte 100 %. |
| `src/programme_catalog.py` | Le catalogue de programmes signé (ANH-138) : demandé au repos, signature Ed25519 vérifiée avec `config/anheart_catalog.pub`, chaque programme revalidé avec les règles de la console, les acceptés écrits sur le magasin ([4.4](#44-séance-programmée-auto), [8.8](#88-le-catalogue-de-programmes-signé-anh-138)). | Rien n'est lu avant la signature ; jamais demandé ni appliqué pendant une séance ; une réponse refusée laisse les programmes tels quels ; ne démarre et n'arme rien. Porte 100 %. |
| `src/record_uplink.py` | L'envoi des séances au tableau de bord, **relues sur le disque** : déclaration, télémétrie, événements, fin, avec un curseur par enregistrement. | La séance en cours d'abord ; rien n'est avancé sans acquittement ; rien n'est abandonné quand le lien retient ; toute lecture et toute écriture de curseur se fait sur un fil `record-io`, bornée en taille et en durée ([section 8](#8-la-synchronisation-avec-le-tableau-de-bord)). Porte 100 %. |
| `src/link_state.py` | L'état du lien que l'opérateur lit sur la page (pastille **Serveur**) : `joignable`, `injoignable`, `incompatible`, `cle refusee`, `en erreur`, `en attente`, `non configure`. Tenu à partir de ce que les échanges du lien ont dit en dernier. | Aucune requête n'est faite pour lui et rien n'en tourne dans le tic de commande ; `joignable` seulement sur une réponse du tableau de bord, dans sa propre forme, qui prend ce que la console envoie, et jamais au-delà de 25 s sans une telle réponse ; jamais changé par une seule requête perdue, ni par les réponses à la question d'arrêt (tests de propriétés) ; le motif donné à la page est une ligne de 160 caractères au plus. Voir [section 14](#14-versions-et-compatibilité). Porte 100 %. |
| `src/contract.py` | Le contrat versionné de ce lien : version, en-tête, décision « ce serveur est-il de ma majeure ? », lecture de `VERSION`. | Seule une version bien formée de la même majeure est acceptée (test de propriété). Voir [section 14](#14-versions-et-compatibilité). Porte 100 %. |
| `src/telemetry.py` | Diffusion de la télémétrie vers les navigateurs connectés. | Le nombre de clients ne ralentit pas la boucle. |
| `src/panel_status.py` | Ce que la page montre des liaisons (variateur, BITalino), et la retenue d'une montée manuelle par la fréquence cardiaque. | Porte 100 %. |
| `src/service_watchdog.py` | Ce que la console dit au gestionnaire de service (systemd) : prête, puis vivante, puis qu'elle s'arrête. | Une notification n'est envoyée que par la ligne qui suit un tic de contrôle revenu ; l'envoi est un datagramme local non bloquant, un échec est compté et oublié ; sans gestionnaire de service, rien n'est envoyé. Voir [3.6](#36-sous-systemd--signe-de-vie-redémarrage-hors-service). Porte 100 %. |
| `src/service_state.py` | Ce que la console garde de ses propres redémarrages, d'un processus au suivant : un fichier à côté des enregistrements. | Trois démarrages après un arrêt non propre en dix minutes mettent la console hors service ; un fichier absent ou abîmé, ou un disque qui refuse, ne le fait jamais ; la remise en service vaut tout de suite, quoi que réponde le disque (tests de propriétés). Porte 100 %. |
| `src/presence/*` | Sûreté par caméra (seule une caméra **simulée** existe). | Voir [section 10](#10-la-caméra-présence). Porte 100 %. |
| `src/web/*` | L'API HTTP, la WebSocket, la page (`static/index.html`, `app.js`), et le certificat de la console (`tls.py`). | Tous les gestionnaires sont des coroutines ; hors boucle locale, un jeton de 16 caractères minimum **et** un certificat sont exigés : la page n'y est servie qu'en TLS ([12.5](#125-la-page-en-tls-hors-de-la-boucle-locale)). Détails : [console-locale.md](console-locale.md). |
| `src/sim/*` | Le sujet simulé (`physiology.py`, FC pilotée par le g réel), l'ECG synthétique (`ecg.py`, comptes ADC bruts), le BITalino simulé (`bitalino.py`) et les autres voies (`sim/signals/*`). | Le vrai traitement ECG travaille sur les comptes simulés. Porte 100 %. |

### 2.6 L'enregistrement de séance (`src/record/`)

| Module | Rôle | Garanties |
|---|---|---|
| `record/schema.py`, `rows.py`, `codec.py`, `ecg.py`, `writer.py`, `reader.py` | Le format d'enregistrement, schéma 2, partagé avec la simulation ([enregistrement.md](enregistrement.md)). | Le writer rend ses erreurs par `Result` ; rien n'est poussé vers le disque avant `sync()`. Porte 100 %. |
| `record/journal.py` | La file bornée et le fil d'écriture `record-journal` de la console. | Remettre une valeur ne prend ni verrou ni fichier et n'attend jamais ; `fsync` toutes les 2 s ; une erreur d'écriture coûte l'enregistrement, jamais la séance ([section 15](#15-lenregistrement-de-séance-boîte-noire-locale)). Porte 100 %. |
| `record/session.py` | L'enregistreur côté boucle : ce que la console voit, mis au format. | Ses points d'entrée ne lèvent jamais ; aucun nom d'opérateur n'est écrit. Porte 100 %. |
| `record/retention.py` | La rétention locale. | Un enregistrement sans dépôt confirmé n'est jamais purgé. Porte 100 %. |
| `record/cursor.py` | Le curseur de synchronisation d'un enregistrement : ce que le tableau de bord en a acquitté. | Un fichier à côté du dossier, jamais dedans ; écrit de façon atomique, en mode 600 ; un curseur illisible ne perd rien, il fait renvoyer l'enregistrement depuis son début ([8.1](#81-ce-qui-est-envoyé-vient-du-disque)). Porte 100 %. |
| `record/upload.py` | La relecture d'un enregistrement pour le tableau de bord : télémétrie à 1 Hz tirée de `ticks.csv`, événements de `events.jsonl` avec leur rang. | Seules les lignes complètes sont lues, une quantité bornée par appel ; relire donne les mêmes points aux mêmes dates ; ne lit ni `drive_frames.jsonl`, ni les blocs ECG, ni `sensors.csv`. Porte 100 %. |
| `record/export.py` | La liste des enregistrements et l'archive `.tar.gz` de l'un d'eux, pour les routes d'export, et les fils qui les lisent (`RecordIo`). | Lues sur deux fils réservés (`record-io`), jamais sur la boucle ni sur les fils du traitement ECG ; une lecture de plus est refusée, jamais mise en attente ; seul un dossier d'enregistrement peut être nommé ([15.6](#156-export)). Porte 100 %. |

---

## 3. La boucle de contrôle

### 3.1 Les tâches de la console

`LocalPanel.run` lance sur une seule boucle asyncio :

| Tâche | Période | Ce qu'elle fait |
|---|---|---|
| `control_cycle` | 0,2 s (5 Hz, `CONTROL_PERIOD`) | le tic de contrôle (`control_step`, ci-dessous), puis le signe de vie au gestionnaire de service |
| `ecg_step` | 0,2 s (`ECG_PERIOD`) | garde le BITalino connecté (nouvel essai toutes les 5 s au plus, délai de connexion 30 s) et pompe les échantillons vers le traitement ECG (sur un fil de travail) |
| `sensor_step` | 1 s | retraite la fenêtre de chaque capteur |
| `presence_step` | 0,05 s (20 Hz) | lit la caméra et applique son verdict |
| `cloud_step` | 1 s | une étape du lien Convex : battement de cœur, programmes, interrogation des lancements. Elle n'attend pas l'envoi des séances ; seule l'écriture du registre des séances perdues, avant le réseau, attend son tour derrière une lecture de l'envoi en cours : 10 s au plus pendant la liste du démarrage (`SCAN_TIMEOUT`), 2 s sinon, puis 2 s pour sa propre écriture |
| `records_step` | 1 s | une étape d'envoi des séances, puis des retours des passagers (ANH-239). Ce qu'elle envoie d'une séance est relu sur le disque par un fil `record-io` réservé : la tâche attend ce fil, la boucle non |
| `roster_step` | 1 s | demande au tableau de bord la liste des passagers quand elle est due (toutes les 60 s au repos, `ROSTER_PERIOD`), jamais pendant une séance ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)) |
| `catalog_step` | 1 s | demande le catalogue signé des programmes au repos, au plus une fois par `CATALOG_PERIOD` (60 s) |
| `operators_step` | 1 s | demande la liste signée des opérateurs au repos, au plus une fois par `OPERATORS_PERIOD` (60 s) |
| `cloud_stop_step` | 50 ms | dit la séance en cours au tableau de bord (déclaration ou confirmation du départ), puis pose la question de l'arrêt demandé (toutes les 3 s en séance). Une tâche à elle : elle n'attend ni l'envoi, ni une retenue de l'envoi, ni le disque, et ne lit aucun fichier |
| `clock_step` | 10 s (`WALL_CLOCK_PERIOD`) | demande au noyau si un service de temps tient l'horloge murale ([12.4](#124-lhorloge-murale-et-le-journal-de-la-console)). Un appel système qui recopie quelques variables du noyau : ni fichier, ni réseau, ni attente. Les portes de départ, l'enregistrement et la page ne lisent que sa dernière réponse, en mémoire |
| `preflight_step` | 1 s (`PREFLIGHT_PERIOD`) | fait avancer le pré-vol ([4.2](#le-pré-vol-anh-142)) : lit la batterie du BITalino au repos quand une passe la demande (l'acquisition est suspendue le temps de la lecture), puis clôt la passe quand plus aucun contrôle n'est attendu. Les contrôles eux-mêmes sont jugés à la demande, en mémoire |
| lecture du STO sur le variateur | 0,5 s (`STO_POLL_PERIOD`) | sous `STO_SOURCE=drive_input` seulement : lit l'entrée du relais de sécurité entre deux tics (`sto-poll`) |
| écriture du démarrage | une fois | après le premier tic, qui a lu le variateur : ce démarrage, pour le processus suivant (`record_start`). Hors des tâches de la console : sa fin n'arrête rien |
| serveur web | - | uvicorn, sur la même boucle |

Quand une tâche se termine (signal SIGINT/SIGTERM, exception, serveur web qui
ne peut pas s'attacher au port), toutes s'arrêtent et le variateur est relâché.
Code de sortie : 0 (normal), 1 (une tâche a échoué, ou la boucle de contrôle
de ce processus est restée plus de 3 s sans terminer de tic, à l'instant de
l'arrêt ou plus tôt), 2 (configuration refusée). Sur un Pi installé, systemd
relance la console après un code 1
([3.6](#36-sous-systemd--signe-de-vie-redémarrage-hors-service)).

Les tâches du lien (`cloud_step`, `records_step`, `cloud_stop_step`,
`roster_step`, `catalog_step`, `operators_step`) et `preflight_step` sont les
seules qui avalent leurs exceptions : le tableau de bord est un observateur, un
bogue de report ne doit pas arrêter une séance ; le pré-vol en est un aussi, et la porte d'armement
rejuge sa liste à chaque départ, dans la tâche de contrôle.
`clock_step` n'en lève pas : une lecture de l'horloge qui échoue est rendue
comme un état (« non vérifiée »), jamais comme une exception.

Un fil à part, `record-journal`, écrit l'enregistrement de séance sur disque.
Ce n'est pas une tâche de la boucle : aucune des tâches ci-dessus n'ouvre ni
n'écrit un fichier d'enregistrement, elles remettent des valeurs à une file en
mémoire ([section 15](#15-lenregistrement-de-séance-boîte-noire-locale)).
`LocalPanel.run` le démarre, la sortie de la console l'arrête après avoir
arrêté le variateur.

### 3.2 Au repos : lecture seule

Tant qu'aucune séance n'a été armée, le runtime **lit** le variateur à 2 Hz
(`IDLE_POLL_PERIOD` = 0,5 s) et n'écrit rien. Exception : s'il trouve le
variateur en `OPERATION_ENABLED` ou l'arbre en rotation sans séance, il prend la
liaison, met la consigne à 0 (commande de marche conservée), verrouille
`drive_precommanded` (QUICK_STOP) et refuse tout départ jusqu'à un acquittement
nominatif.

### 3.3 Un tic de la console (`LocalPanel.control_step`)

1. Un E-STOP web est transmis au runtime (`request_estop`) ; le dernier signe
   de présence de la page est transmis (`note_presence`).
2. La boîte aux lettres est vidée et son ordre donné au runtime (départ
   manuel, départ programmé, cible manuelle, réarmement de défaut, fin de
   séance). Ce que le runtime en a fait revient à la page comme événement,
   sous l'identifiant de la demande : `taken` s'il l'a pris, `refused` avec la
   raison sinon. L'identifiant retourne à la boîte tel qu'il en est venu : le
   runtime ne le voit pas. Le variateur est attendu pendant ce pas et pendant
   le pas 4, et le serveur web répond entre-temps : une demande acceptée
   pendant un tic est prise par le tic suivant, et la boîte lui garde sa place.
3. En simulation, le variateur simulé avance, et le sujet simulé reçoit la
   vitesse mesurée.
4. Le runtime fait son tic.
5. Le tic est remis à l'enregistrement de séance (en mémoire seulement), et ce
   que l'enregistrement a à dire à l'opérateur part vers la page comme
   événement `recording`. L'instant de ce tic est dit au journal, par une
   affectation : c'est ce qui lui permet de savoir quelles trames du variateur
   n'appartiennent à aucune séance
   ([15.2](#152-aucune-écriture-dans-la-boucle)). Deux tics font une lecture
   de plus, d'un entier en mémoire : celui qui arme une séance, juste avant de
   toucher le variateur, et celui qui la termine lisent combien de trames la
   liste du variateur a refusées jusque-là, pour que l'enregistrement compte
   celles de sa séance et aucune autre.
6. L'instantané est publié vers la page.

Une fois le tic revenu, et seulement alors, la tâche de contrôle le dit au
gestionnaire de service (`LocalPanel.control_cycle`,
[3.6](#36-sous-systemd--signe-de-vie-redémarrage-hors-service)).

### 3.4 Un tic du runtime (`TrainingRuntime._tick`), dans cet ordre

0. **Au repos seulement** : lecture du variateur (voir 3.2).
1. **Le keepalive d'abord** : écriture de la consigne déjà en vigueur (LFRD),
   puis une lecture d'état (ETA, RFRD, LCR, LFT). Si la boucle cale, les
   écritures cessent et le ttO du variateur l'arrête seul.
2. Deuxième mot d'un réarmement de défaut en cours (`SHUTDOWN` 0,2 s après
   `FAULT_RESET`).
3. Calcul de la phase de la séance. C'est là aussi que le runtime constate
   qu'une séance est finie : le premier tic où sa phase vaut `DONE`. Le
   constat est gardé jusqu'au départ suivant. Deux choses le lisent, avec la
   consigne en vigueur : `session_overrun`, qui ne juge plus une séance finie,
   et l'ouverture d'une fin de séance, qui ne se fait plus sur une séance
   finie (voir `session_overrun` en [5.2](#52-les-18-règles-du-superviseur)).
4. **Évaluation de la sécurité** (`SafetySupervisor.evaluate`) avec une
   observation qui ne contient **aucune** demande de la loi de commande.
5. **Commande** : un `match` sur l'action du verdict (table ci-dessous). La loi
   de commande n'est consultée que dans deux branches, et plafonnée.
   Toute hausse d'un programme, y compris vers une demande déjà décidée et
   pour son premier pas, passe par `_increase_permitted(now)`. La porte
   `_rise_reading_recent(now)` exige un âge connu, fini et au plus égal au
   plus petit de `RuntimeLimits.rise_reading_within` (**2,5 s**) et de la
   fraîcheur du suiveur (`TrackerLimits.stale_after`), fixé à la
   construction, pour la dernière lecture acceptée par le suiveur. Sinon le runtime tient la **consigne appliquée**,
   recale la loi sur cette vitesse (`rebase`) et remet la base de temps du
   mouvement au tic courant. En manuel occupé, `_heart_rate_hold(now)` lit
   la même porte avant de laisser monter la consigne. Les descentes et la
   priorité des verdicts sont inchangées ; la loi, l'affichage et les
   compteurs gardent leur fraîcheur de **4 s**.
6. `_settle` : si la phase ne demande plus de mouvement, la consigne est 0 et
   RFRD montre l'arrêt, alors `SWITCH_ON` (transition 5) puis `SHUTDOWN`
   (transition 2). Sinon rien n'est envoyé.
7. Compteurs de temps en zone, et plus une fois la phase `DONE` atteinte, le
   tic qui l'atteint compris (ANH-234) ; instantané.

**L'instantané ne calcule rien pour l'écran.** En séance manuelle, la page
affiche l'heure d'arrivée de la rampe (`arrivee ~m:ss`). C'est une marche du
profil de mouvement, cycle par cycle, de la consigne en vigueur jusqu'à la
cible (`ramp_duration`) : plus de cinq cents pas de 0 à la vitesse nominale
avec les limites livrées. Le tic la faisait pour chaque instantané d'une
rampe. Mesuré sur la console en simulation, pendant une montée de 0 à
1380 tr/min moteur : 1,2 ms par tic en médiane et 2,5 ms au plus, alors que
tout le reste du tic prenait 0,04 ms ; 0,66 s sur les 106 s de la montée.
L'instantané porte maintenant la rampe sans la parcourir (`Ramp` : consigne,
cible, limites, géométrie), et c'est la lecture qui la parcourt
(`ManualView.ramp_eta`), une fois par instantané quel que soit le nombre de
pages ouvertes. Le tic d'une montée revient à 0,04 ms. L'opérateur lit le
même nombre : la marche part des valeurs que l'instantané a gardées, pas de
l'état du runtime au moment de la lecture. Cette lecture se fait sur le même
fil que la boucle, entre deux tics : elle ne s'intercale jamais entre une
décision de sécurité et son écriture, ce que le tic ne faisait pas non plus
(l'instantané est sa dernière étape). La seule marche qui reste dans un tic
est celle d'une fin de séance, faite une fois, pour la règle `session_overrun`
(voir [5.2](#52-les-18-règles-du-superviseur)). Mesures faites sur un poste
de développement, jamais sur le Pi.

Si le tic lève une exception : verdict `tick_exception` (GO_SILENT), consigne
mise à zéro de façon synchrone, silence, puis l'exception remonte et la console
s'arrête.

### 3.5 Les niveaux d'action

L'action la plus sévère l'emporte (`max` sur `SafetyAction`).

| Niveau | Rang | Ce que fait le runtime |
|---|---|---|
| `NONE` | 0 | Suit la loi de commande (programme) ou la cible de l'opérateur (manuel), au rythme du profileur de mouvement. |
| `FREEZE` | 1 | Garde la dernière consigne ; la loi de commande n'est pas consultée. Il ne retient pas un arrêt demandé : si une fin de séance est en cours (STOP à la console ou depuis le site, entre autres) ou si la cible manuelle vaut 0, la consigne descend vers 0 aux limites de mouvement, dès le tic suivant, comme sans verdict. Il ne retient pas non plus la descente prévue d'un programme : à partir de la phase COOLDOWN, la consigne descend de la même façon, dès le premier tic de cette phase. |
| `REDUCE` | 2 | Descend la consigne (programme : 15 tr/min moteur/s ; manuel : aux limites de mouvement) et continue de réguler sans jamais monter. |
| `RAMP_DOWN` | 3 | Fin de séance : phase COOLDOWN, consigne vers 0 par la rampe logicielle (programme 15 tr/min/s, manuel aux limites de mouvement). |
| `QUICK_STOP` | 4 | Consigne à 0 **tout de suite**, commande de marche **gardée** : le variateur décélère sur sa propre rampe mise en service (3-4 s). Ce n'est pas un arrêt « immédiat ». |
| `GO_SILENT` | 5 | Consigne à 0 une dernière fois (synchrone), puis **plus aucune trame**, lectures comprises. Le ttO du variateur prend l'arrêt en charge. Sans retour : ni acquittement, ni nouvel armement ; il faut redémarrer le processus. |

Un `FREEZE` ou un `REDUCE` qui n'est pas verrouillé se lève seul, et le runtime
suit de nouveau la loi de commande ou la cible, sans clic (voir
[5.1](#51-principes)). Cela vaut tant que le bras tourne. Une fois que le bras
a tourné dans une séance, une consigne qui revient à 0 sans que personne l'ait
demandé, sous `REDUCE` ou sous `NONE` par la loi de commande, termine la séance
sur le verrou `session_standstill` (voir
[5.2](#52-les-18-règles-du-superviseur)). Un STOP n'est pas dans ce cas, même
donné sous un `FREEZE` : la séance se termine sur `operator_stop`, sans verrou
de plus. Une cible manuelle mise à 0 pendant qu'un avertissement tient, `FREEZE`
compris, est suivie jusqu'à 0, et cette arrivée à 0 termine la séance sur le
même verrou (lecture prudente, voir
[securite.md](securite.md#77-un-arrêt-demandé-descend-toujours-même-sous-freeze-anh-175)).
Le retour au calme d'un programme n'est pas dans ce cas non plus, qu'il se
fasse sous un `FREEZE` ou sans verdict : la séance se termine sur
`programme_complete`, à la durée prévue, sauf si la cause d'un `FREEZE` non
verrouillé dure jusqu'au RAMP_DOWN verrouillé de sa règle, qui termine alors
la séance comme avant
([securite.md](securite.md#78-la-descente-prévue-dun-programme-est-suivie-sous-freeze-anh-189)).

### 3.6 Sous systemd : signe de vie, redémarrage, hors service

Sur un Pi installé, systemd lance la console, attend de ses nouvelles et la
relance quand elle meurt ou se tait ([pi-image.md](pi-image.md#le-chien-de-garde)).
Ce qui suit est la part de la console. Rien ici ne lance une séance, et rien
ici n'est le filet du moteur : une console qui ne fait plus de tic n'envoie
plus de trame, et c'est le délai de communication du variateur (ttO) qui
arrête le moteur, bien avant que systemd ne réagisse
([securite.md](securite.md#9-console-figée-ou-plantée--redémarrage-contrôlé-anh-162)).

**Le signe de vie : un tic revenu, et rien d'autre.** La tâche de contrôle
répète `control_cycle` : un tic (`control_step`), puis une notification au
gestionnaire de service (`ServiceWatchdog.tick_completed`). La seconde ligne
n'est atteinte que si la première est revenue.

| Ce qui arrive au tic | Ce que systemd entend |
|---|---|
| il revient (y compris console verrouillée, silencieuse sur le variateur, ou hors service) | `READY=1` au premier, puis `WATCHDOG=1` à chacun |
| il lève une exception | rien ; la console sort avec le code 1 |
| il ne revient pas (appel qui n'aboutit jamais, boucle bloquée, processus figé) | rien |
| il revient en retard, plus de 3 s après le précédent (la boucle ou le processus a été figé, puis relâché) | `WATCHDOG=1`, comme pour tout tic revenu ; le processus est marqué, et son arrêt ne sera pas propre (voir « L'arrêt » plus bas) |

Aucun minuteur, aucune autre tâche et aucun fil n'envoie cette notification :
un tic bloqué ne peut pas être couvert par une boucle qui tourne encore à côté.
« Revenu » est tout ce qu'elle dit. Une console qui a verrouillé un verdict ou
qui est passée en `GO_SILENT` fait toujours ses tics et reste dite vivante : la
relancer est une décision d'opérateur, pas celle du chien de garde.

L'envoi est un datagramme sur un socket local non bloquant (protocole
`sd_notify`, variable `NOTIFY_SOCKET`). Personne à l'écoute, ou une file pleine
en face : l'appel rend la main tout de suite, l'échec est compté
(`watchdog.failed` dans `GET /api/panel`), dit une fois dans le journal, et le
tic suivant envoie le sien. Sans `NOTIFY_SOCKET` (poste de développement,
tests, image lancée à la main), rien n'est envoyé et rien n'est compté.

**L'arrêt, et le gel dont on se souvient.** Quand la console s'arrête
d'elle-même, elle le dit (`STOPPING=1`) : le temps que met le variateur à
s'arrêter n'est pas pris pour une boucle figée. Et son arrêt n'est **pas
propre**, donc code de sortie 1 et rien d'écrit comme arrêt propre, dès que sa
boucle de contrôle est restée plus de 3 s sans terminer de tic (le seuil où
`loop_stall` passe en `GO_SILENT`) :

* à l'instant où l'arrêt commence (un tic bloqué, par exemple) ;
* **ou à n'importe quel moment depuis le démarrage de ce processus** : un tic
  revenu plus de 3 s après le précédent le marque
  (`ServiceWatchdog.tick_completed`), et rien ne l'efface.

La seconde règle est un verrou gardé pour la vie du processus, et il le faut.
Une console figée n'est pas arrêtée pendant qu'elle est figée : c'est l'arrêt
de systemd qui la réveille (il fait suivre son signal d'arrêt d'un signal de
reprise, et `docker run` relaie les deux). Vu dans la CI le 10 octobre 2026
(job `pi-install`, exécution 38072378030) : console figée par `SIGSTOP`,
`Watchdog timeout` à 10 s, réveil, **un** tic 10,09 s après le précédent
(`loop_stall`, `GO_SILENT`), puis seulement l'arrêt, traité en 60 ms. Jugé sur
« la boucle tourne-t-elle maintenant », cet arrêt passait pour propre, et une
console qui se fige et revient sans cesse n'était jamais comptée. Le tic en
retard est donc la preuve, pas son effacement.

Le seuil est celui où le superviseur se tait. Les deux ne mesurent pas au
même endroit du tic (le superviseur entre deux évaluations, ce verrou entre
deux fins de tic) : ils s'accordent à la durée d'un tic près. Un processus qui
porte ce verrou a donc aussi un verdict `loop_stall` verrouillé, à ce tic ou
au suivant, et c'est `GO_SILENT` dès que le temps a été perdu entre deux tics,
ce qui est le cas d'un processus figé. Il faut de toute façon qu'un opérateur
regarde cette console. Que l'arrêt vienne de systemd dix secondes plus tard ou
d'une personne le lendemain, le démarrage qui suit est compté comme suivant un
gel. Le verrou n'envoie rien et ne retient rien : les notifications restent
une par tic revenu, tic en retard compris. Il ne change que le code de sortie.

**Les redémarrages en boucle : hors service.** Chaque redémarrage est un
nouveau processus qui ne sait rien du précédent. Ce qui doit lui survivre est
dans un petit fichier, `service-state.json`, à côté des enregistrements de
séance (`src/service_state.py`).

| Quoi | Règle |
|---|---|
| Arrêt propre | la console est sortie d'elle-même avec le code 0, et l'a écrit en dernier, variateur arrêté et enregistrement clos. Tout le reste est un arrêt **non propre** : mort, exception, boucle figée, coupure de courant |
| Démarrage après un arrêt non propre | compté, avec son instant sur l'horloge monotone de la console |
| Processus mort avant son premier tic | pas compté par la console : il n'a jamais écrit son démarrage (voir plus bas). Il ne s'est jamais dit prêt non plus : c'est systemd qui le compte, dans sa propre limite |
| Hors service | au **troisième** démarrage après un arrêt non propre en **dix minutes**, pendant un même démarrage du système. Les instants d'un autre démarrage du système ne se comparent à rien et ne sont pas repris : une machine coupée au mur chaque soir n'est pas une boucle |
| Ce que fait une console hors service | tout sauf armer : elle sert sa page, fait ses tics, lit le variateur, arrête et verrouille un variateur trouvé en marche. Un départ manuel, programmé ou venu du tableau de bord est refusé avec la raison et la marche à suivre |
| Combien de temps | jusqu'à ce qu'un opérateur nommé la remette en service (`POST /api/service/restore`, page Securite). Ni le temps, ni un redémarrage propre, ni un redémarrage du Pi ne le lèvent |
| Remise en service | vaut tout de suite, en mémoire. Elle est ensuite écrite sur un fil à part, 5 s au plus. Si le disque refuse, la page le dit, et la console revient hors service après son prochain redémarrage, à lever de la même façon. Elle ne lance rien : un départ demande toujours une attestation et un départ explicite |
| Fichier absent | premier démarrage : en service |
| Fichier illisible ou abîmé | compté comme **un** arrêt non propre, jamais comme une raison d'être hors service. Conséquence assumée, à faire valider par le chef de projet : si la console était hors service, un fichier abîmé la remet en service sans opérateur nommé |
| Disque qui ne prend pas le fichier | rien n'est refusé ; la page dit que l'état n'est pas gardé. Chaque démarrage compte alors pour un et le compte n'atteint jamais trois : la détection de boucle est inactive tant que le disque refuse |
| À la main | supprimer `/var/lib/anheart/records/service-state.json`, console arrêtée, revient à une remise en service |

Ce mécanisme ne peut donc jamais retenir une machine pour de bon : la page qui
dit « hors service » est celle qui le lève.

**Le démarrage après un arrêt non propre (EX-3).** Au démarrage, avant que la
boucle tourne, la console **lit** ce fichier et regarde le dernier
enregistrement de séance (`listing` de `src/record/export.py`, qui sait ce
qu'est un enregistrement clos). Si le processus précédent n'a pas écrit son arrêt propre,
ou si le dernier enregistrement est resté ouvert sans qu'un démarrage l'ait
déjà signalé, elle écrit un événement `warning` dans son journal et dans le
journal hors séance ([15.9](#159-le-journal-hors-séance)) :
`unclean_stop: demarrage apres arret non propre : enregistrement de seance
<nom> non clos`. Un enregistrement resté ouvert le reste pour toujours : il est
signalé par un démarrage, pas par tous ceux qui suivent.

**Le variateur d'abord.** Rien de cela ne parle au variateur. Son état est lu
par le premier tic, comme avant, avant que la boîte aux lettres puisse
contenir un ordre. Ce que ce changement ajoute vient après ce premier tic :
la console ne se dit prête à systemd qu'alors, et c'est alors seulement
qu'elle **écrit** ce démarrage sur le disque, sur un fil à part
(`LocalPanel._record_start`). L'écriture, avec sa synchronisation, est la
seule opération qu'une carte SD fatiguée peut rendre lente : elle ne se place
jamais entre un démarrage et le premier regard sur le variateur.

Ce qui reste avant le premier tic est deux lectures, dans le dossier que le
journal vient de préparer : le fichier d'état et la liste des enregistrements,
comme les autres fichiers que la console lit pour démarrer (sa version, ses
limites, ses profils). Leur place ne peut pas compter pour le moteur : tant
que le premier tic n'a pas eu lieu, la console n'envoie aucune trame, donc un
variateur laissé en marche n'entend aucun maître et son propre délai de
communication court. Retarder la première lecture ne garde jamais un moteur
commandé ; cela retarde seulement le second filet, la mise à zéro par la
console, de la durée de ces lectures, à côté des secondes que met le
programme à se charger.

**État transmis au tableau de bord (ANH-148).** Le heartbeat porte maintenant
`health.restart_loop`, lu depuis `ServiceDesk.status().out_of_service`, le
même état que `service` dans `GET /api/panel`. Sans ServiceDesk, la valeur
est inconnue (`null`). Le diagnostic est présenté dans la carte de santé
du tableau de bord avec la date du rapport, et ne remplace aucune décision
locale de sécurité.

Vérifié par `tests/test_service_watchdog.py` (le protocole, sur un vrai socket
local, et le coût d'un envoi que personne ne prend),
`tests/test_service_state.py` (le compte, d'un processus au suivant, et ses
propriétés), `tests/test_supervised_console.py` (la vraie console sur l'horloge
réelle, face à un modèle de systemd : un tic qui ne revient pas arrête les
notifications alors que la boucle tourne ; une exception ou une boucle figée
finit le processus ; une console gelée puis réveillée par son arrêt sort en
erreur, qu'un tic en retard ait tourné avant l'arrêt ou non ; le démarrage
n'est écrit qu'après la première lecture du variateur ; au redémarrage, un
variateur laissé en marche est arrêté et verrouillé, et rien ne bouge avant
qu'un opérateur ait attesté, acquitté, démarré et donné une cible) et
`tests/test_out_of_service_console.py` (la page
et les routes d'une console hors service). Avec le vrai systemd : le test
d'installation de bout en bout ([pi-image.md](pi-image.md#5-ce-que-la-ci-vérifie)).
Rien sur un vrai Pi.

---

## 4. Les séances : manuelle et programmée

### 4.1 Occupation déclarée

Avant tout mouvement, l'opérateur déclare l'occupation, figée pour la séance :

| Occupation | Sens | Plafond (`LocalConfig.ceiling_for`) | Règles de FC |
|---|---|---|---|
| `bench` (banc) | personne à bord : moteur désaccouplé, ou bras accouplé capsule vide ou lestée, sans personne | `MOTOR_MAX_RPM` (300 par défaut, jamais plus de 1380) | désactivées (la FC n'est pas celle d'un passager) ; toutes les autres règles actives |
| `occupied` (personne à bord) | un passager, choisi dans la liste du tableau de bord ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)) | **refusé** tant que les paramètres médicaux ne sont pas signés ([12.6](#126-les-paramètres-médicaux-signés-anh-139)) ou que `OCCUPANCY_OCCUPIED_ENABLED=false` ; sinon le plus bas de `MOTOR_MAX_RPM` et du plafond avec personne à bord du fichier médical (`occupied_ceiling_g`, 1,2 g résultant dans le fichier livré, environ 990 tr/min moteur au rayon de référence de 1,5 m) | toutes actives ; une FC fraîche et fiable est exigée pour démarrer |

Une séance de banc ne nomme aucun passager : un départ `bench` qui en nomme un
est refusé. Une séance avec personne à bord en nomme un, que la liste tenue au
moment de l'armement porte, avec une année de naissance réglée sur le site et un
âge d'au moins `min_rider_age` du fichier médical signé
([section 11](#11-lâge-minimum-du-passager)), en manuel comme en programmé.

La valeur 1,2 g est un paramètre provisoire du fichier médical signé
(`config/medical_parameters.json`, [12.6](#126-les-paramètres-médicaux-signés-anh-139)),
en attente de validation médicale (ANH-98) et d'ingénierie (jalon M6). Aucun
`.env` ne la change.

### 4.2 Portes communes à tout départ (`_refuse_arming`, `_arm`)

Dans l'ordre, rien ne touche le variateur avant les sept premières :

1. Le runtime n'est ni arrêté (`shutdown`) ni silencieux.
2. **Attestation E-STOP** faite depuis ce démarrage du processus (texte exact :
   « a latching mushroom emergency stop is wired normally-closed into P24 -> STO
   and the STO jumper has been removed »), par un opérateur nommé. Sous
   `STO_SOURCE=bridged_declared`, l'attestation de banc à sa place
   ([2.2](#banc-déclaré-ponté--bridged_declared-anh-92)).
3. Aucun verdict en vigueur (sinon il faut acquitter).
4. Contrôle de pré-vol **STO pret** : seule une lecture `READY` permet
   l'armement. `OPEN`, `UNKNOWN` (échec, lecture ancienne ou jamais reçue) et
   `NOT_CONFIGURED` donnent le refus nommé `StoNotReady`, avec l'état et son
   détail. Une source absente signifie non configurée, jamais prête. Le tic
   et cette porte lisent uniquement la valeur en mémoire ; la tâche STO fait
   les lectures Modbus. Sous `STO_SOURCE=bridged_declared`, `BRIDGED` arme une
   séance manuelle de banc seulement ; tout départ avec personne à bord est
   refusé (`StoBridgedOnBoard`). Ce contrôle garde ses propres refus ; les
   autres contrôles du pré-vol forment la liste de la porte 7.
5. Runtime au repos (`IDLE` ou `FINISHED`).
6. Sur la console : au moins 500 Mo et 36 016 inodes libres sous le dossier
   d'enregistrement de séance, d'après la dernière mesure du fil du journal ;
   refus aussi si cet espace n'a pas pu être mesuré, ou si la mesure a plus de
   15 s (`RecordStorageLow`, [15.4](#154-départ-refusé-sous-500-mo)). Demandée en
   dernier, pour que l'opérateur entende d'abord ce que lui seul peut lever.
7. Sur la console : **le pré-vol** (ANH-142, [ci-dessous](#le-pré-vol-anh-142)),
   jugé pour l'occupation du départ. Le premier contrôle bloquant qui n'est
   pas vert refuse le départ (`PreflightRefused`) avec sa raison :
   `demarrage refuse : pre-vol : batterie BITalino 20 % < 30 %`. Un
   avertissement ne refuse rien. Rien n'est attendu ici : la porte juge ce que
   la console sait à cet instant.
8. Ouverture de la liaison et lecture du variateur. S'il est en
   `OPERATION_ENABLED` : arrêt, verrou `drive_precommanded`, refus. S'il est en
   défaut : refus (`DriveInFault`), **sans réarmement automatique**. Depuis le
   11 octobre 2026, la console refuse ce départ plus tôt quand elle le peut :
   si le dernier relevé publié par la boucle, vieux de 2 s au plus, montre le
   variateur en défaut, la route de démarrage répond 409 sans rien déposer
   ([console-locale.md, section 6](console-locale.md#6-page--tableau-de-bord-)).
   Cette porte-ci reste la seule qui compte : la route ne la remplace pas, et
   un lancement venu du tableau de bord distant ne passe que par elle.
9. Relecture de tFr, HSP, LSP, ACC, dEC ; refus si LSP ≠ 0, HSP > tFr ou
   HSP > 50,0 Hz. ttO et SLL ne sont **pas** relus (adresses Modbus non
   vérifiées) : chaque armement écrit un avertissement dans le journal demandant
   de les vérifier au clavier.
10. Nouvelle vérification STO après ces lectures (même règle, banc seulement sous
   `bridged_declared`), puis mise sous tension de
   l'étage de sortie : LFRD = 0, puis `SHUTDOWN` →
   `SWITCH_ON` → `ENABLE_OPERATION`. Si le mot d'activation échoue sans réponse,
   la sortie est supposée active : verrou `enable_unconfirmed` (QUICK_STOP).

L'attestation et l'acquittement viennent avant les contrôles qui peuvent se
rétablir : l'opérateur voit d'abord l'action humaine exigée. Le contrôle STO
précède l'occupation du runtime et l'espace disque. La surface locale le
vérifie aussi avant de déposer un départ manuel ou programmé ; le tableau de
bord distant reçoit sa raison de refus. Cette vérification précoce ne remplace
jamais celle du runtime au moment de l'armement.

**Avant ces portes, sur la console : l'horloge murale, pour une personne à
bord seulement.** Un départ déclaré « personne à bord » (séance manuelle
`occupied`, ou tout programme) est refusé quand aucun service de temps ne
tient l'horloge murale, ou quand son état n'a pas pu être lu
(`LocalPanel._clock_refusal`, [12.4](#124-lhorloge-murale-et-le-journal-de-la-console)) :
l'enregistrement d'une telle séance est une preuve, et doit être daté par une
horloge dont quelqu'un répond. Le refus est demandé avant le runtime, après la
caméra : rien n'a touché le variateur. Il ne lit que la dernière réponse
gardée en mémoire. Un départ de banc, lui, n'est jamais refusé pour cela : la
séance démarre et l'opérateur est prévenu. `OCCUPANCY_OCCUPIED_ENABLED=false`
refuse avant l'horloge : elle ajoute un refus à un mode ouvert, elle n'en ouvre
aucun. Le pré-vol (porte 7) juge aussi l'horloge, plus strictement : avec une
personne à bord, l'erreur que le service de temps garantit doit rester sous
5 s.

#### Le pré-vol (ANH-142)

Une seule liste ordonnée, `CONTROLS` dans `src/training/preflight.py`, fait le
pré-vol. Chaque contrôle a un identifiant, un libellé, une gravité avec une
personne à bord et une au banc (ou « sans objet » au banc), une attente
maximale, et une fonction pure qui rend `Ok(détail)` ou la raison du refus. La
même liste sert partout : la porte d'armement ci-dessus (pour chaque départ,
local ou distant), le pré-vol d'un lancement venu du tableau de bord, la page
« Pre-vol » de la console ([console-locale.md, section 17](console-locale.md#17-page--pre-vol--anh-142)),
le journal de la console (`logbook/events.jsonl`, une ligne `kind: preflight`
par passe terminée) et le battement de cœur (`preflight_last`,
`bitalino_battery_pct`). Un contrôle matériel à venir (porte fermée, harnais
bouclé) est une entrée de plus : la page, le journal et le battement de cœur
suivent sans changement.

| Ordre | Contrôle | Personne à bord | Banc | Ce qui le met au vert |
|---|---|---|---|---|
| 1 | `drive_link` | bloquant | bloquant | une lecture de l'état du variateur de moins de 2 s. Les paramètres (tFr, HSP, LSP, ACC, dEC) restent relus et jugés à chaque armement (porte 9) : la liste le dit, elle ne les relit pas |
| 2 | `drive_state` | bloquant | bloquant | variateur ni en défaut, ni en marche, aucune séance en cours |
| 3 | `estop` | bloquant | bloquant | l'attestation du démarrage de la console (porte 2) |
| 4 | `verdict` | bloquant | bloquant | aucun verdict en vigueur (porte 3) |
| 5 | `disk` | bloquant | bloquant | la porte 6 (500 Mo libres), dans ses mots |
| 6 | `clock` | bloquant | avertissement | horloge synchronisée, erreur garantie (`maxerror` du noyau) sous 5 s. Une horloge temps réel seule ne suffit pas. Sur un système qui ne peut pas être interrogé (le Mac du banc), l'erreur est inconnue : rouge avec une personne à bord, orange au banc. Avec le variateur simulé (`MOTOR_BACKEND=sim` : aucun moteur réel, personne dans une capsule simulée), cette erreur inconnue est orange même avec une personne à bord ; une horloge que personne ne tient y reste rouge |
| 7 | `contract` | bloquant | bloquant | aucun refus de contrat du tableau de bord ; console non reliée : sans objet ; tableau de bord muet : orange, non vérifié |
| 8 | `medical` | bloquant | sans objet | paramètres médicaux signés. La version attendue n'est pas jugée (aucune référence du serveur) |
| 9 | `incidents` | bloquant | avertissement | aucun incident grave ouvert ou analysé annoncé par le dernier poll (`incidents_open_high`, contrat 1.10, ANH-145, lu sur le lien lui-même), **et** ce compte tient toutes les séances mal terminées : aucune séance de cette exécution terminée sur `emergency_stop`, `safety_verdict` ou `tick_exception` dont le tableau de bord n'a pas acquitté la fin, aucun enregistrement d'une exécution précédente dont il n'a pas acquitté la fin (elle n'est connue qu'une fois lu), et un poll demandé après le dernier acquittement d'une telle fin, qui a rendu un compte lisible (`CloudSync.unreported_stop`) ; une séance que l'envoi abandonne (déclaration ou fin refusée pour de bon), et la fin d'une séance sans enregistrement que le redémarrage oublierait, sont écrites à côté des enregistrements (`.sync-lost-stops.json`) et retiennent, redémarrage compris (un enregistrement illisible, toujours dû, est listé et retient de nouveau à chaque démarrage), jusqu'à l'acquittement nommé de l'opérateur, page Pré-vol, qui ne lève que ces séances perdues ([console-locale.md](console-locale.md#acquitter-une-séance-perdue-anh-145)) ; une fin que le lien n'a pas vue compte comme une fin inconnue. Un compte non nul ou une telle séance ferme tout départ avec une personne à bord, et n'est qu'un avertissement au banc (EX-4 d'ANH-145) ; sans compte jamais lu (aucun poll reçu, console non reliée, aucun fichier) et sans telle séance, orange « non annonces ». Depuis ANH-149, seul un compte lu change celui qui est tenu (une réponse sans compte lisible, d'un serveur antérieur à 1.10 ou d'une valeur illisible, garde le dernier), et chaque changement est écrit dans `data/incidents_open_high.json`, relu au démarrage comme celui de `drive_interventions` : un compte non nul d'avant le redémarrage bloque avec sa date, un 0 d'avant est orange avec sa date, un fichier illisible est orange et dit au journal. Un compte relu au démarrage n'est jamais un compte demandé après la fin d'une séance terminée sur un arrêt : la retenue de cette séance ne se lève qu'à un compte lu depuis |
| 10 | `drive_interventions` | bloquant | avertissement | aucun défaut variateur en attente d'intervention annoncé par le dernier poll (`drive_interventions_due`, contrat 1.16, ANH-149, lu sur le lien lui-même) : un défaut que la console ne réarme pas, tant que son incident n'est pas clos ou qu'aucune entrée `intervention` du carnet de bord ne le nomme. Un compte non nul ferme tout départ avec une personne à bord, programme comme séance manuelle occupée, et n'est qu'un avertissement au banc. Seul un compte lu le change : un poll sans réponse, une réponse d'une autre majeure ou une réponse sans compte lisible (serveur antérieur à 1.16, valeur illisible) gardent le dernier. Chaque changement est écrit dans `data/drive_interventions_due.json` (fichier privé, vidé sur le disque, renommé, puis son répertoire vidé : une coupure de courant juste après ne ramène pas l'ancien compte) et relu au démarrage sans suivre de lien ni attendre sur un tube nommé, 4 Kio au plus (autre chose : illisible, orange, dit au journal) : un compte non nul d'avant le redémarrage bloque de même, avec la date de son annonce (`compte annonce avant le redemarrage, le ... UTC, pas encore relu`), jusqu'à un poll qui dit 0 ; un 0 d'avant le redémarrage est orange, avec sa date, jusqu'au poll suivant. Jamais lu (aucun fichier, console non reliée) : orange « non annoncees ». Un fichier illisible est orange aussi, jamais pris pour 0, et le journal le dit. La séance qui a fini sur le défaut est tenue par le contrôle `incidents` jusqu'à un poll demandé après sa fin, qui porte aussi ce compte |
| 11 | `bitalino` | bloquant | avertissement | BITalino connecté, aucune lecture de sa batterie attendue ni en cours, batterie lue à cette passe au moins `BITALINO_MIN_BATTERY_PCT` (30 % par défaut), lue il y a moins de 30 min |
| 12 | `ecg` | bloquant | sans objet | qualité ECG `good` sans interruption depuis 30 s |
| 13 | `temperature` | avertissement | avertissement | Pi sous 70 °C, mesuré par le pré-vol à chaque pas (zone thermique du noyau), console reliée ou non ; non mesurée (hors Linux) : orange |
| 14 | `cloud` | avertissement | avertissement | tableau de bord joignable ; sinon la séance reste possible, et l'opérateur est prévenu |
| 15 | `records` | avertissement | avertissement | aucun enregistrement de séance en attente d'envoi |
| 16 | `software` | avertissement | avertissement | toujours orange, « non jugee » : le serveur ne donne aucune version de référence |

Les gravités du banc suivent la décision du pilote du 29 octobre 2026 : sans
personne à bord (capsule vide ou lestée d'environ 80 kg, vitesse pilotée,
aucune règle cardiaque), une horloge non fiable, un BITalino absent ou une
batterie basse ne créent aucun danger pour une personne, et les premiers essais
se font au banc, souvent sans Internet. Ils sont visibles et écrits, ils ne
bloquent pas. Un incident grave ouvert non plus (ANH-145, EX-4 : « seules les
séances manuelles en banc restent possibles ») : il ferme les séances
programmées et tout départ avec une personne à bord, et laisse la séance de
banc qui permet d'en chercher la cause. Cette règle, plus précise et plus
récente, remplace pour ce seul contrôle la décision du 29 octobre, qui le
bloquait aussi au banc. Un défaut variateur en attente d'intervention de même
(ANH-149), à ceci près que la console est ici plus stricte que le serveur : le serveur ne ferme que les séances programmées (le ticket parle de séances programmées), la console ferme tout départ avec une personne à bord, séance manuelle occupée comprise. Un défaut que la console ne réarme pas (`manual_reset_only`, ou un code inconnu de [`contracts/drive-faults.json`](../contracts/drive-faults.json)) demande d'inspecter le variateur avant que quelqu'un monte ; une fois le variateur remis sous tension il ne montre plus de défaut, et le compte du serveur est tout ce que la console en sait. La séance de banc reste possible : c'est elle qui essaie la machine après l'intervention. Tous les autres contrôles bloquants bloquent aussi le
banc.

**Les passes.** Une passe commence avec la console, chaque fois que la
console revient au repos après une séance (donc avant chaque séance), et quand
l'opérateur la demande (« Relancer »). Elle lit la batterie du BITalino au
repos, dès qu'il acquiert normalement (connecté, en acquisition, sans
reconnexion en cours), ou y renonce après 15 s. Chaque contrôle qui n'est pas
vert est « en cours » jusqu'à son attente maximale, comptée depuis le début de
la passe, puis rouge ou orange : la lecture et les contrôles courent ensemble,
et aucune passe ne dure plus que l'attente la plus longue, celle de l'ECG
(44 s : la lecture, 8 s de fenêtre du traitement, puis 30 s de signal good).
Une passe nominale comme une passe sans BITalino finit en moins de 45 s. La passe
terminée est écrite une fois au journal, et son verdict est celui du
battement de cœur suivant. Elle est jugée pour le départ le plus exigeant que
la console peut faire : avec une personne à bord si les programmes ou
`OCCUPANCY_OCCUPIED_ENABLED` sont ouverts, au banc sinon. La page montre les
deux occupations.

**La porte n'attend jamais.** À l'armement, la liste est jugée sur ce que la
console sait à cet instant : un contrôle encore « en cours » dans la passe
refuse le départ s'il est bloquant pour cette occupation. Le pré-vol d'un
lancement venu du tableau de bord (`LocalPanel.preflight_remote_start`) le
juge pour son occupation : un programme avec une personne à bord, une séance
de banc lestée (ANH-250) au banc, où une batterie, un ECG ou une horloge ne
font qu'avertir. Il refuse avec la même raison, avant toute confirmation au
serveur ; le tableau de bord reçoit la séance en échec avec
`refusee par la machine : pre-vol : <raison>`. À la console, le bouton de
confirmation de la carte « Depart distant » reste grisé tant qu'un contrôle
bloquant est rouge pour ce type de lancement.

**La lecture de la batterie.** Le BITalino ne répond à `state` qu'au repos :
l'acquisition est arrêtée le temps de la lecture, puis reprend au pas suivant
(`EcgLink.read_battery`). Un seul verrou possède le port, pour la connexion et
le démarrage comme pour la lecture : jamais de `state` pendant l'ouverture
d'une liaison. Rien n'est lu pendant que le lecteur rouvre une liaison perdue,
ni sur un transport qui ne sait pas dire sa batterie (RFCOMM du Mac : son
acquisition n'est pas arrêtée pour rien). Avant `state`, ce que le flux avait
envoyé avant l'octet d'arrêt est vidé du port (lu jusqu'à 0,25 s de silence,
20 fois au plus) : lu comme la réponse, il passerait la somme de contrôle une
fois sur seize et donnerait une fausse batterie. L'attente du port et toute la
lecture, arrêt compris, tiennent en 15 s ; au-delà la lecture est abandonnée,
et si elle avait commencé la liaison est fermée : le client revient au repos
(ni connecté, ni en acquisition, sans appareil), même coupé au milieu d'un
arrêt qui ne répond pas, et la console le rouvre au pas suivant. Cette
fermeture a la même borne de 15 s : une fermeture de port qui ne finit pas
libère le port quand même. Un lecteur laissé derrière par une telle coupure
garde son propre ordre d'arrêt et son propre état de reconnexion : il ne
reprend jamais la liaison, ne retire jamais l'appareil de l'acquisition
suivante et ne lui donne aucune donnée lue en retard. Un appareil ouvert à
la reconnexion mais qui refuse de démarrer est refermé, et une liaison connectée
dont l'acquisition ne redémarre pas (Bluetooth perdu pendant la lecture, que le
client au repos ne voit pas) est fermée : la tentative suivante l'ouvre à
nouveau au lieu de la redémarrer sans fin. Une liaison perdue dont la reconnexion est
interrompue n'est plus dite connectée : la console la rouvre. Tant qu'une
lecture est attendue ou en cours, le contrôle `bitalino` est rouge avec une
personne à bord (attendue : « a relire » ; en cours : l'ECG est suspendu), et
la fenêtre ECG repart de zéro : seuls comptent les échantillons pris après la
lecture.

**La batterie du BITalino est une calibration à prouver.** La conversion de la
lecture brute en pourcentage (`battery_percent` dans `src/bitalino_client.py`)
suppose que le canal ABAT est la lecture sur 10 bits, contre une référence de
3,3 V, de la moitié de la tension de l'unique élément LiPo, vide à 3,4 V et
plein à 4,2 V, linéaire entre les deux. Rien de cela n'a été mesuré : à
vérifier au banc sur le vrai BITalino, avec un voltmètre sur l'élément, avant
de se fier au seuil de 30 % avec une personne à bord. Le transport RFCOMM du
Mac ne sait pas lire la batterie : elle y est illisible (orange au banc).

**Limites.** L'ECG est jugé sur l'image de chaque tic (5 Hz) : deux mesures
arrivées entre deux tics ne sont vues que par la dernière. L'âge d'une lecture
de batterie est borné à 30 min, sans relecture automatique : au-delà, le
contrôle demande de relancer le pré-vol. Le manifeste de l'enregistrement
(`preflight`) reste `null` : le résultat est dans le journal de la console, pas
dans l'enregistrement de la séance.

### 4.3 Séance manuelle

* Démarrée depuis la console (`/api/manual/start`), ou, pour une seule sorte,
  par un lancement du site confirmé à la console : une séance de banc lestée
  (contrat 1.9, ANH-250). Le lien Convex ne construit alors qu'un départ
  manuel de banc (`Occupancy.BENCH`), après la confirmation physique et
  l'attestation de l'opérateur ; jamais un départ avec une personne à bord,
  jamais une vitesse : la cible se règle à la console.
* Refusée si l'opérateur n'est pas nommé, si le plafond est hors de
  `[min_run, HSP]`, ou (personne à bord) sans FC fiable, sans passager de la
  liste du tableau de bord, sans année de naissance réglée sur le site, ou pour
  un passager de moins de `min_rider_age` du fichier médical
  ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)).
* L'opérateur fixe une **cible en tr/min de sortie** ; elle doit valoir 0 ou,
  convertie en tr/min moteur, être dans `[55, plafond]`. Hors de ce domaine elle
  est **refusée**, jamais arrondie (ex. 0,5 tr/min de sortie = 25 tr/min moteur,
  refusé).
* Sans verdict imposant une autre consigne, celle-ci marche vers la cible au
  rythme du profileur (0,25 tr/min de sortie/s = 12,4 tr/min moteur/s,
  et 0,03 g/s), montée comme descente.
* **Aucune cible n'attend sur un bras à l'arrêt** (ANH-178). Tant que quelque
  chose retient une montée et que la consigne appliquée vaut 0, une cible non
  nulle est refusée (`set_manual_target` rend `HeldAtStandstill`, qui porte ce
  qui retient). Une cible déjà saisie est remise à 0 au tic où quelque chose
  retient le bras à l'arrêt (`_withdraw_waiting_target`), et la console le dit
  une fois (`cible de <n> tr/min moteur remise a 0 : …`), sauf au tic où un
  avertissement vient lui-même d'amener la consigne à 0 : la séance se termine
  au tic suivant et cette fin le dit. À la fin de chaque tic : consigne à 0 et
  montée retenue, donc cible à 0. Ce qui retient, et ce que dit le message
  avant « puis redonner la cible » :
  * un verdict, verrouillé ou non : `le verdict <règle> tient le bras a
    l'arret. Attendre qu'il soit leve` (verrouillé : `L'acquitter une fois sa
    cause levee`) ;
  * personne à bord, dernière lecture acceptée par le suiveur absente,
    d'âge inconnu ou supérieur à **2,5 s** (`rise_reading_within`) :
    `pas de frequence cardiaque utilisable, rien ne monte depuis
    l'arret. Attendre une frequence cardiaque fiable` ;
  * personne à bord, tendance de la FC inconnue (moins de 5 lectures depuis le
    début de l'historique : premières secondes de l'ECG, ou après un saut
    confirmé) : `tendance de la frequence cardiaque pas encore connue, rien ne
    monte depuis l'arret. Attendre quelques secondes de lecture` ;
  * personne à bord, FC en baisse de plus de 20 bpm/min sur 5 lectures (garde
    vasovagale) : `la frequence cardiaque baisse trop vite, rien ne monte
    depuis l'arret. Attendre qu'elle se stabilise` ;
  * le variateur n'a pas confirmé l'écriture du premier pas : `le variateur
    n'a pas confirme la consigne, elle n'est pas redemandee. Verifier la
    liaison`. Ce cas ne peut pas être refusé à la saisie : la cible est
    acceptée, le pas est demandé une fois, puis elle est retirée. Le message
    ne dit pas que le bras est resté à l'arrêt : si la trame est arrivée et
    que seule sa réponse s'est perdue, le variateur garde ce pas pendant un
    tic, jusqu'au zéro du maintien de liaison suivant, et le runtime ne peut
    pas distinguer les deux cas.

  Les trois raisons de FC (`RiseHold`) ne sont pas des verdicts : rien n'est à
  acquitter, l'opérateur attend ce que dit le message et retape sa cible. Ni
  un avertissement qui se lève, ni un acquittement, ni une FC qui revient ou
  se stabilise ne mettent donc le bras en mouvement. Une cible de 0 est
  toujours acceptée. Décisions du 6 octobre 2026, mesures et coûts dans
  [securite.md](securite.md#76-aucune-cible-manuelle-nattend-sur-un-bras-à-larrêt-anh-178).

  La page affiche ces trois raisons avant qu'une cible soit tapée.
  `TrainingRuntime.manual_rise_hold()` rend la réponse de la garde
  (`_heart_rate_hold`) à l'instant de l'appel, comme le fait le refus : `None`
  hors séance manuelle en cours, et toujours avec une capsule vide. La console
  la publie dans `/api/panel` (`manual_rise_hold`). La garde n'est énoncée
  qu'à cet endroit : la page ne la recalcule pas. Le refus à la saisie et
  la retenue au tic partagent donc le même délai de 2,5 s, même si la valeur
  de FC reste affichée jusqu'à 4 s.
* **Sur un bras qui tourne, la cible reste gardée.** Une cible tapée pendant qu'un
  FREEZE, un REDUCE, la garde de la FC (pas de FC utilisable, tendance inconnue
  ou en baisse rapide) ou un variateur qui ne confirme pas retiennent la
  montée d'un bras en mouvement est acceptée et gardée ; la consigne reste où
  elle est, puis suit la cible quand la retenue disparaît, sans clic à cet
  instant. Capsule vide, la FC ne retient rien. Sous un FREEZE, une cible plus
  basse mais non nulle est tenue de la même façon. Seule une cible de 0 y est
  suivie tout de suite : c'est un arrêt demandé (section 7).
* **Départ normal avec une personne à bord** : l'ECG tourne avant le départ,
  la FC est utilisable et sa tendance connue. Si elle est stable, la première
  cible est acceptée et, avec les limites livrées, le premier pas est écrit au
  tic suivant, ou au second quand le profileur n'a pas encore de base de temps
  (premier tic de la séance, tic qui suit un FREEZE). La garde vasovagale se
  ferme aussi sur une variation ordinaire de deux battements en cinq
  secondes : la cible est alors refusée et se retape (coût estimé dans
  securite.md, 7.6).
* Phase HOLD pendant toute la séance ; au bout de 3600 s
  (`MANUAL_SESSION_LIMIT`), le runtime demande la fin de séance comme un STOP :
  la consigne descend, même sous FREEZE ([section 7](#7-ce-qui-se-passe-physiquement-à-larrêt)).
  Cette fin est jugée par `session_overrun` sur sa propre échéance, et non
  sur les 3600 s qu'elle vient d'atteindre : la limite, plus la descente
  attendue depuis la vitesse en vigueur à cet instant et la rampe du
  variateur, plus la récupération, plus 30 s. Une séance menée à sa limite se
  termine donc sans alerte, à grande vitesse aussi : voir
  [5.2](#52-les-18-règles-du-superviseur).
* Après une fin de séance, la cible vaut 0 : une nouvelle séance exige un
  nouveau départ. Une consigne ramenée à 0 par un avertissement termine la
  séance sur le verrou `session_standstill`, capsule vide comprise (voir
  section 5). Une cible que l'opérateur met lui-même à 0, sans avertissement,
  ne la termine pas : il peut redonner une cible. Mise à 0 pendant qu'un
  avertissement tient (un FREEZE compris, sous lequel elle est maintenant
  suivie), elle termine la séance sur ce même verrou quand la consigne arrive
  à 0.

### 4.4 Séance programmée (AUTO)

Portes supplémentaires, dans l'ordre (`LocalPanel._start_programme`) :

1. Paramètres médicaux signés (sinon : « parametres medicaux non signes (…) :
   console en mode banc seulement, aucune seance programmee ni personne a
   bord », voir [12.6](#126-les-paramètres-médicaux-signés-anh-139)), puis
   `PROGRAMS_ENABLED=true` (sinon : « seances programmees desactivees
   (PROGRAMS_ENABLED=false, jalon M5) : utiliser MANUEL »).
2. Le passager et ses deux valeurs (`LocalPanel._rider_for`). Départ tapé à la
   console : un passager que la liste du tableau de bord tenue **à l'armement**
   porte encore, avec sa FC max et son année de naissance réglées sur le site
   ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)) ; rien de ce qui
   est tapé à la console ne compte. Lancement venu du tableau de bord : les
   valeurs que porte le lancement.
3. Âge du passager ≥ `min_rider_age` du fichier médical (voir [section 11](#11-lâge-minimum-du-passager)).
4. Plafond « personne à bord » disponible (`OCCUPANCY_OCCUPIED_ENABLED=true`) :
   un programme a toujours quelqu'un à bord.
5. Le profil se résout, ajusté à la FC max de ce passager ; tous les contrôles
   cardiaques sont refaits pour cette personne (notamment
   `zone_high ≤ 0,9 × FC max`, 0,9 étant `zone_ceiling_fraction` du fichier
   médical, et palier dur ≤ FC max).
6. `max_rpm` du profil ≤ plafond personne à bord.
7. Caméra (si configurée) : la porte de départ accepte.
8. Horloge murale tenue par un service de temps ([4.2](#42-portes-communes-à-tout-départ-_refuse_arming-_arm)).
9. Portes du runtime : celles de 4.2, plus les paliers cardiaques du profil
   **égaux** à ceux du superviseur (`hr_hard_max_bpm` / `hr_critical_bpm` du
   fichier médical), et un plan de commande constructible.

Un refus s'affiche sur la console et, pour un lancement venu du tableau de bord,
est renvoyé comme séance échouée avec la raison.

**Phases.** Durées prises dans le profil :

| Phase | Ce qui se passe |
|---|---|
| `BASELINE` | Moteur arrêté. La FC de repos est mesurée (dernière valeur fraîche et fiable). Si aucune n'est mesurée, la machine reste à l'arrêt : aucune FC de repos n'est inventée. |
| `WARMUP` | La consigne monte vers la zone, plafonnée à `floor(max_rpm × warmup_rpm_ceiling_fraction)`. Se termine tôt dès que la FC atteint `zone_low_bpm`. |
| `HOLD` | La loi de commande module la vitesse pour tenir la FC dans la zone. Si elle ramène la consigne jusqu'à 0 (FC durablement au-dessus de la zone), la séance se termine sur le verrou `session_standstill` : elle ne se repose pas à 0 pour repartir ensuite (voir [5.2](#52-les-18-règles-du-superviseur)). |
| `COOLDOWN` | Consigne vers 0 (fin normale ou verdict). Se termine sur arrêt confirmé, ou au bout de la durée de cooldown du profil. |
| `RECOVERY` | Moteur arrêté, passager toujours à bord, **toutes les règles de FC restent actives** (phase au plus fort risque vasovagal). |
| `DONE` | Programme terminé. Les règles de FC et `attendant_absent` s'arrêtent. `session_overrun` ne juge plus la séance dès que la consigne en vigueur est 0 : une séance finie n'est plus mesurée contre sa durée (voir [5.2](#52-les-18-règles-du-superviseur)). |

**Loi de commande** (`hr_control.py`) :

* PI en forme incrémentale (vitesse), recalé à chaque tic sur la consigne
  réellement appliquée : pas d'intégrateur séparé qui s'emballe, reprise sans à-coup
  après un FREEZE.
* Pas de terme dérivé.
* Une décision toutes les **5 s** (la boucle tourne à 5 Hz, les tics
  intermédiaires répètent la demande).
* Gains **estimés**, en attente d'un essai indiciel sur la vraie machine :
  Kp = 3 tr/min par bpm, Ti = 40 s.
* Bande morte asymétrique : la correction commence 3 bpm sous le haut de zone,
  mais tolère la dérive jusqu'à 1 bpm au-dessus du bas.
* Pente max du programme : 15 tr/min moteur/s (`RUNTIME_LIMITS.slew`) ; chaque
  changement non urgent passe en plus par le profileur anti-nausée.
* **Garde vasovagale** : la consigne ne peut pas **monter** tant que la pente de
  la FC sur les 5 dernières lectures acceptées est inférieure à −20 bpm/min, ou
  inconnue (`RuntimeLimits.falling_trend`, `trend_samples`).
* **Porte de montée**, pour chaque tic et le premier pas aussi : la dernière
  lecture acceptée par `HeartRateTracker` doit avoir **2,5 s au plus**
  (`RuntimeLimits.rise_reading_within`, `_rise_reading_recent`). Une lecture
  sans FC ne rafraîchit pas cette acceptation. Au-delà de la borne, la
  consigne appliquée est tenue et la loi adopte la vitesse tenue ; les
  descentes restent permises. À 1 Hz, une lecture isolée sans FC laisse
  2,0 à 2,2 s entre acceptations : 2,5 s tolère ce trou et sa gigue. Avec le
  vrai pont ECG du banc à 5 Hz, le jog DSP de référence de 1 800 s cumule
  hors verdict 240,4 / 158,8 / 151,4 s de porte fermée pour les délais
  1,5 / 2,5 / 4 s : 7,4 s de coût à 2,5 s par rapport à 4 s. Les sept
  références gardent leur durée et leur cause de fin ; leurs chiffres et le
  rejeu des 724 pertes sont dans
  [securite.md](securite.md#la-porte-de-montée--délai-et-mesures-anh-214).
  Mesures sur le banc logiciel seulement, jamais sur la machine réelle.
* Filtre d'entrée (`HeartRateTracker`) : FC hors de 25..240 bpm rejetée, saut de
  plus de 25 bpm entre deux lectures rejeté (réinitialisé après 3 rejets
  consécutifs), médiane de 3 lectures, une lecture n'est « fraîche » que 4 s
  (`HEART_RATE_STALE_AFTER`), et seulement si son numéro de séquence a avancé.

**Profils livrés** (`config/profiles.default.json`) : `standard_30_min` et
`standard_45_min`, zone 118-138 bpm, paliers 148/158, `max_rpm` 276 tr/min
moteur (5,5 tr/min de sortie). Ils **ne peuvent pas atteindre leur zone** sur le
sujet modélisé (constat 7 de `simulation/README.md`) : ce sont des profils de
banc. La zone « jog » 145-155 bpm n'est pas livrée ; elle existe dans les
scénarios de simulation.

**D'où viennent les programmes (ANH-138).** Du catalogue de programmes
signé, publié sur le site par l'équipe Anheart ([8.8](#88-le-catalogue-de-programmes-signé-anh-138)) :
la console ne garde, dans `data/profiles.local.json` (dossier ignoré par
git), que ceux qu'elle a revalidés et acceptés, avec la révision du
catalogue et la version médicale sous laquelle elle les a acceptés. Les
profils livrés sont ses **programmes de secours** : chargés seulement tant
qu'aucun catalogue signé n'a été accepté (pas encore de magasin, ou un
magasin illisible mis de côté), et le site affiche alors « programmes de
secours ». Un magasin écrit avant ANH-138, sans catalogue, reste chargé tel
quel jusqu'au premier catalogue accepté, et le site le montre de la même
façon. Aucune route de la console n'écrit plus un profil
(`PUT` et `DELETE /api/profiles` sont retirés). Les portes ci-dessus
s'appliquent à un programme du catalogue comme à tout autre, à chaque
départ, après sa revalidation à la réception et à chaque démarrage de la
console, qu'elle ait un tableau de bord ou non. Sur une console où
`OCCUPANCY_OCCUPIED_ENABLED=false`, le catalogue n'y laisse aucun programme
(porte 4) ; une séance de banc lancée du site part quand même.

### 4.5 Le passager : la liste du tableau de bord (ANH-84)

`src/roster.py`. Le tableau de bord sert à la machine la liste de ses passagers
(`GET /api/machine/roster`) : les comptes qui détiennent le droit de lancement
sur cette machine et restent membres actifs de son organisation, chacun avec
son identifiant Convex (`userId`), son nom, sa FC max (mesurée, sinon estimée
depuis l'année de naissance, la même que le site utilise pour un lancement) et
son année de naissance. Un gestionnaire les règle sur le site ; la console les
affiche et ne les modifie pas.

* **Quand** : au démarrage de la console, puis toutes les 60 s
  (`ROSTER_PERIOD`) **au repos** ; jamais pendant une séance. La route n'est pas
  limitée en débit côté Convex. La demande part d'une tâche à elle
  (`LocalPanel.roster_step`, `CloudSync.refresh_roster`), une à la fois : une
  liste lente ou qui ne vient pas ne retarde ni le battement de cœur ni
  l'interrogation des lancements ([8.6](#86-ce-que-la-synchronisation-ne-peut-pas-coûter)).
* **Une réponse remplace la liste tenue, en entier** : un passager qu'elle ne
  porte plus n'est plus proposé, et un départ qui le nomme est refusé, par la
  route puis par la boucle à l'armement.
* **Sans réponse** (réseau, 5xx, 426, 429, route inconnue, réponse illisible),
  la dernière liste est gardée **15 minutes** au plus après sa réception
  (`ROSTER_MAX_AGE`, décision du responsable produit du 15 octobre 2026 ; une
  constante du logiciel, pas une clé du `.env`) ; au-delà, personne n'est
  proposé jusqu'à la réponse suivante. **Clé refusée** (401, 403) : la liste
  est vidée aussitôt. Console sans `MACHINE_API_KEY` : aucune liste, donc ni
  séance programmée ni séance manuelle avec personne à bord ; le banc reste
  possible.
* **Mémoire seulement.** Le nom n'est jamais écrit : ni dans l'enregistrement,
  ni dans le journal hors séance, ni dans les journaux de la console (qui ne
  disent que des nombres de passagers et la raison d'un échec). Aucune phrase de
  refus ne le cite, et l'enregistreur le retient en plus parmi les mots à
  masquer. Après un redémarrage, la liste revient à la première réponse.
* **Lecture de la réponse** (`parse_roster`) : une entrée dont l'identifiant ne
  peut pas être écrit tel quel dans l'enregistrement (`[A-Za-z0-9_-]{1,64}`, et
  jamais `local`) ou dont le nom est vide est écartée et comptée ; un passager
  présent deux fois ne l'est qu'une. Une FC max hors de 100..220 bpm ou qui n'est
  pas un entier, une année de naissance hors de 1900..2100 : valeur **inconnue**,
  jamais remplacée par une autre ; le passager reste proposé et une séance
  programmée pour lui est refusée pour cette valeur.
* **Âge** : année de l'horloge murale du Pi − année de naissance − 1, comme
  `ageFrom` côté Convex (jamais plus vieux). Un âge hors de 0..120 ans est un
  refus : c'est le cas d'une horloge en retard sur l'année de naissance (une
  horloge restée en 1970 pour une personne née après 1970). Une horloge restée
  dans le passé mais après la naissance donne un âge **trop jeune**, jamais trop
  vieux (née en 1940, une personne a 29 ans sur une horloge de 1970) : l'erreur
  va vers le refus de l'âge minimum. Une horloge **en avance** peut au
  contraire vieillir le passager, quand elle compte déjà une année que la date
  vraie n'a pas atteinte : l'erreur va alors vers l'acceptation de l'âge
  minimum. Une personne à bord est de toute façon refusée sur une horloge
  murale que personne ne tient (4.2) ; le Mac du banc, qui ne juge pas son
  horloge, n'a pas cette garde
  ([console-locale.md](console-locale.md#ligne-horloge--lheure-de-la-machine)).
* **Séance manuelle avec personne à bord** : le passager nommé doit être dans la
  liste, avoir une année de naissance réglée sur le site, et un âge d'au moins
  `min_rider_age` du fichier médical, compté comme pour un programme (`roster.age_of`,
  `LocalPanel._cleared_on_board`). La FC max n'est pas demandée : rien n'y est
  ajusté en manuel.
* **Séance déclarée** : une séance lancée ici est envoyée à
  `/api/machine/training/local` avec `userId` et, tant que la console l'a en
  mémoire, `subjectLabel` (le nom). Après un redémarrage, elle part avec
  `userId` seul, relu dans le manifeste (`subject_id`). Une séance de banc ne
  porte ni l'un ni l'autre, et `occupancy` vaut `bench`.

Ce que la liste ne fait pas : ce qui change sur le site après la dernière
réponse n'est vu qu'à la suivante. Un droit retiré, mais aussi une **FC max
abaissée** ou une **année de naissance corrigée** : jusqu'à la réponse suivante,
le programme est ajusté à l'ancienne FC max et l'âge compté depuis l'ancienne
année. Au repos, la réponse suivante arrive dans la minute ; sans réseau, une
valeur ancienne sert au plus 15 minutes, puis personne n'est proposé. Convex revérifie le droit à la déclaration
de la séance et ne l'attribue pas à un passager qui ne l'a plus (ANH-180). La
revérification à l'armement est ANH-144. Depuis le contrat 1.6, l'aptitude et le
consentement sont servis par `fit`, `fitnessValidUntil`, `consent` et
`fitnessQuestionnaireVersion`. La porte `roster.cleared_to_board`, appelée à
part de `passenger_of`, les vérifie avant tout départ avec personne à bord,
manuel ou programmé, et avant la confirmation puis à l'armement d'un lancement
distant ([console-locale.md](console-locale.md)).

---

## 5. Le superviseur de sécurité

`src/training/safety.py`, une instance partagée entre le runtime et la page web.

### 5.1 Principes

* **Il ne voit pas la demande de la loi de commande.** `SafetyObservation` ne
  contient ni vitesse désirée ni décision ; seulement des mesures (dont
  `commanded_rpm`, ce qui a été écrit au variateur, et la dernière lecture de
  FC utilisable, `last_usable_heart_rate`) et quelques constats du
  runtime sur ce qu'il a lui-même écrit ou décidé (la consigne est en rampe ;
  la consigne est revenue à 0 sans que personne l'ait demandé, champ
  `stopped_by` ; la séance est finie, champ `session_over` ; une fin de
  séance est ouverte, champ `ending` ; en séance manuelle, le bras est à
  l'arrêt et aucune cible n'attend, champ `nothing_waits`). Aucun de ces
  champs n'est une demande, et `stopped_by` ne peut qu'ajouter un verdict.
  `nothing_waits` (11 octobre 2026) n'est lu par aucune règle : il ne sert
  qu'à la phrase affichée (voir « non verrouillé » plus bas), et le même
  verdict, même règle, même action, même verrou, sort avec ou sans lui.
  `session_over` ne fait taire qu'une règle, `session_overrun` : il réunit
  deux faits (la séance a atteint la phase `DONE` depuis son départ, et la
  consigne en vigueur est 0) et vaut « non » par défaut. `ending` ne peut que
  retarder cette même règle, d'une durée finie, jamais l'avancer ni la faire
  taire : il porte trois valeurs fixées à l'ouverture de la fin (l'instant,
  la descente attendue depuis la consigne en vigueur à cet instant, la durée
  de la récupération) et vaut « aucune fin » par défaut. Raison de la
  première phrase : lors d'un malaise
  vasovagal la FC **baisse** ; la loi de commande y lit « sous la zone » et
  veut accélérer.
* **Il ne touche jamais le fil** : pas de Modbus, pas d'`await`. C'est une
  fonction pure des mesures et de son historique.
* **Chaque règle est indépendante**, puis on garde la plus sévère.
* **La péremption et les tendances prennent la dernière lecture utilisable.**
  `_ingest` avance l'horloge de `hr_stale` à son **instant de mesure** et
  l'ajoute une fois à l'historique de `hr_drop`, `hr_rate` et
  `hr_unresponsive`, même si une lecture sans FC l'a dépassée avant le tic.
  Le numéro de séquence utilisable doit avancer : répétitions, reculs et
  présentation de la même lecture dans les deux champs ne comptent pas deux
  fois. Si plusieurs utilisables arrivent entre deux tics, **seule la
  dernière** entre dans l'historique, comme avant ; ce n'est pas une file de
  toutes les lectures intermédiaires. Une utilisable conservée d'avant le
  départ ancre aussi `hr_stale` à sa mesure, donc peut faire intervenir la
  péremption plus tôt dans la séance, du côté sûr. L'horloge ne part du
  départ que si aucune utilisable n'a été fournie.
* **Deux niveaux de persistance** :
  * **verrouillé (latch)** : le verdict monte dans un « plancher » qui ne
    redescend **que** par un acquittement humain nominatif. Tout ce qui est au
    niveau RAMP_DOWN ou au-dessus est verrouillé, ainsi que `comms_lost`,
    `operator_estop`, `loop_stall` et toute alerte venue d'un autre fil ;
  * **non verrouillé** : FREEZE ou REDUCE réévalué à chaque tic, qui disparaît
    quand sa cause disparaît (ex. une électrode qui revient). Raison écrite dans
    le code : si chaque coupure de 10 s exigeait un clic, l'opérateur cliquerait
    par réflexe, y compris sur un défaut variateur. **Quand il disparaît, si
    la séance est encore active, la consigne suit de nouveau seule la
    régulation ou la cible**, sans geste de l'opérateur : c'est voulu tant que
    la vitesse a seulement été maintenue ou baissée, et la phrase du verdict le
    dit à l'écran (`SELF_CLEARING` : « NOT LATCHED: it lifts by itself… »)
    tant que la séance peut encore prendre de la vitesse. Elle n'est pas
    ajoutée sur un bras manuel à l'arrêt dont la cible vaut 0
    (`nothing_waits`) : rien n'y remontera. Cela s'arrête à
    l'arrêt : une fois que le bras a tourné dans une séance, une consigne qui
    revient à 0 sans que personne l'ait demandé, amenée par un REDUCE ou par la
    régulation cardiaque elle-même, termine la séance sur le verrou
    `session_standstill` (section 5.2). Ce sont les décisions des 5 et 6
    octobre 2026
    ([ANH-176](https://linear.app/anheart/issue/ANH-176/le-bras-peut-repartir-seul-en-cours-de-seance-quand-un-avertissement),
    [securite.md](securite.md#7-décisions-des-5-et-6-octobre-2026-sur-les-reprises-automatiques)).
    Ce que la règle ne couvre pas y est listé : le premier mouvement d'une
    séance programmée, même après un avertissement pendant la BASELINE. En
    séance manuelle, rien n'attend sur un bras à l'arrêt, ni derrière
    l'avertissement ni derrière la fréquence cardiaque : la cible y est
    refusée ou remise à 0 (voir [4.3](#43-séance-manuelle)), donc la cible
    « suivie de nouveau » y vaut 0.
* **Acquittement** (`acknowledge`) : exige un nom ; refusé si rien n'est
  verrouillé ; **refusé pour GO_SILENT** (définitif) ; refusé tant que
  l'opérateur n'a pas déclaré le champignon d'arrêt d'urgence relâché
  (`estop_released=True`) si un E-STOP est verrouillé. Acquitter pendant que la
  cause est encore là est permis : la règle se redéclenche au tic suivant.
  En séance manuelle, acquitter un verdict qui tenait un bras à l'arrêt ne met
  rien en mouvement : aucune cible n'a pu y rester en attente
  ([4.3](#43-séance-manuelle)). Deux cas où le mouvement suit un acquittement
  restent, comme avant : sur un bras qui tourne, acquitter un FREEZE verrouillé
  laisse la consigne suivre de nouveau la régulation ou la cible ; et un
  programme tenu avant son premier mouvement fait ensuite son départ normal.
* Les règles de FC (`hr_*`) ne jugent pas en phase `DONE` ni en occupation
  `bench`.

### 5.2 Les 18 règles du superviseur

Valeurs par défaut de `SafetyLimits`. Seuls `hard_max_bpm` et `critical_bpm`
n'ont pas de défaut dans la classe ; la console les prend du fichier médical
signé, `hr_hard_max_bpm` / `hr_critical_bpm` (148 / 158 dans le fichier livré,
[12.6](#126-les-paramètres-médicaux-signés-anh-139)).

| Id | Condition | Seuils par défaut | Action | Verrou |
|---|---|---|---|---|
| `operator_estop` | E-STOP de la page (ou autre appel à `latch_estop`) | aucun délai | QUICK_STOP | oui ; l'acquittement exige « champignon relâché » |
| `drive_fault` | l'état CiA402 lu est FAULT | aucun délai | RAMP_DOWN (le variateur a déjà appliqué sa propre réaction) | oui ; se redéclenche tant que le défaut est affiché |
| `comms_lost` | échanges ratés d'affilée ≥ seuil | 3 échanges | GO_SILENT | oui, définitif |
| `hr_drop` | chute confirmée de FC que la baisse de charge n'explique pas ; en séance manuelle occupée avec FC de repos, aussi toute chute de 25 bpm depuis le pic (détail ci-dessous) | fenêtre 30 s ; 25 bpm ; médianes de 5 (niveau) et 9 (pic) ; 4 lectures consécutives ; marge repos 15 bpm ; fenêtre de charge 120 s | RAMP_DOWN | oui |
| `hr_hard_max` | FC > palier dur pendant 5 s continues (bande de relâche 5 bpm). La FC jugée est la dernière FC utilisable : une lecture sans FC ne relance pas le délai (détail ci-dessous) | 148 bpm, 5 s ; dernière FC utilisable jugée jusqu'à 10 s d'âge | RAMP_DOWN | oui |
| `hr_critical` | FC ≥ palier critique, sur la même FC jugée que `hr_hard_max` | 158 bpm, aucun délai ; dernière FC utilisable jugée jusqu'à 10 s d'âge | QUICK_STOP | oui |
| `hr_rate` | pente (moindres carrés) des médianes glissantes de 5 lectures sur 60 s, étendue ≥ 20 s, > limite | 25 bpm/min ; relâche sous 15 bpm/min | REDUCE | non |
| `hr_stale` | âge depuis la dernière lecture utilisable à séquence nouvelle, même dépassée par une lecture sans FC avant le tic ; depuis le départ seulement si aucune n'a été fournie | > 10 s FREEZE ; > 30 s REDUCE ; > 60 s RAMP_DOWN | FREEZE → REDUCE → RAMP_DOWN | seulement le niveau RAMP_DOWN |
| `hr_unresponsive` | sur 300 s (étendue ≥ 240 s, ≥ 10 points par moitié) la charge moyenne monte d'au moins 0,08 g, la seconde moitié est à ≥ 0,15 g, et la FC moyenne monte de moins de 3 bpm | 300 s, 0,08 g, 0,15 g, 3 bpm | REDUCE | non |
| `current_high` | courant moteur (LCR) > seuil d'alerte pendant 10 s (relâche 0,2 A sous le seuil) ; ou > seuil de coupure | alerte 2,4 A / 10 s ; coupure 3,2 A immédiat (plaque 2,15 A) | REDUCE (alerte) ; RAMP_DOWN (coupure) | alerte non ; coupure oui |
| `no_load` | consigne ≥ 100 tr/min, sortie active, courant < 0,2 A pendant 3 s (phase ouverte, pas de moteur, mauvais registre) | 0,2 A, 100 tr/min, 3 s | RAMP_DOWN | oui |
| `tracking_error` | vitesse mesurée hors de l'enveloppe de plus de 60 tr/min moteur pendant 2 s, sortie active | 60 tr/min, 2 s | RAMP_DOWN ; **GO_SILENT** si l'écho LFRD est aussi faux depuis 1 s | oui |
| `reverse_rotation` | vitesse mesurée de signe opposé à la consigne et > 10 tr/min | 10 tr/min, aucun délai | QUICK_STOP | oui |
| `session_overrun` | séance en cours (le runtime ne l'a pas constatée finie : `session_over` faux) **et** durée écoulée depuis le départ > échéance + 30 s. L'échéance est la durée du programme (3600 s en séance manuelle) ; pour une séance qui a ouvert une fin de séance à temps, la plus tardive de cette durée et de l'échéance de la fin (ouverture + descente attendue depuis la consigne en vigueur à l'ouverture, plus la récupération une fois la consigne à 0) | 30 s | RAMP_DOWN | oui ; se redéclenche tant que la séance n'est pas finie |
| `loop_stall` | écart entre deux tics > 3 périodes ; > 15 périodes | 0,6 s → FREEZE ; 3,0 s → GO_SILENT | FREEZE ou GO_SILENT | oui (les deux) |
| `attendant_absent` | aucun signe de présence de la page depuis… (mesuré depuis le départ s'il n'y en a jamais eu) | > 60 s FREEZE ; > 120 s RAMP_DOWN | FREEZE → RAMP_DOWN | seulement RAMP_DOWN |
| `setpoint_unconfirmed` | LFRD relu ≠ LFRD écrit pendant 1 s | 1 s | RAMP_DOWN | oui |
| `session_standstill` | le runtime constate (`stopped_by`) que, dans cette séance et après que le bras a tourné, la consigne est revenue à 0, écriture acquittée par le variateur, sans que personne l'ait demandé : par un REDUCE (`hr_stale`, `hr_rate`, `hr_unresponsive`, `current_high` au niveau d'alerte) ou par la régulation cardiaque | aucun délai | RAMP_DOWN : la séance se termine à l'arrêt, le détail nomme la cause | oui ; se redéclenche tant que la séance arrêtée n'est pas finie (phase `DONE`) |

**`session_standstill` en détail.** La règle ne juge aucune mesure : elle lit
le constat que le runtime fait à un seul endroit, à la fin de l'étape de
commande du tic (`TrainingRuntime._note_standstill`), et le verdict tombe au
tic suivant. Le runtime ne fait pas ce constat : si la séance se terminait
déjà (STOP de l'opérateur, COOLDOWN ou RECOVERY du programme, verdict qui a
terminé la séance) ; en séance manuelle, si aucun avertissement ne tient (la
consigne ne suit alors que la cible de l'opérateur, qui a donc demandé ce 0) ;
si la consigne n'a jamais quitté 0 (BASELINE). Séance `bench` ou `occupied`,
c'est la même règle. Une cible 0 tapée pendant qu'un avertissement baisse la
vitesse est comptée comme l'arrêt de l'avertissement.

**`session_overrun` en détail.** La règle arrête une séance qui dure plus que
son programme : la machine tournerait alors sans plan. La durée qu'elle mesure
est le temps écoulé depuis le départ, et ce temps continue de courir après la
fin de la séance, jusqu'au départ suivant. La règle ne juge donc qu'une séance
**en cours**
([ANH-181](https://linear.app/anheart/issue/ANH-181/la-regle-session-overrun-se-verrouille-apres-la-fin-dune-seance-et)).
Avant ce correctif elle se verrouillait sur une machine au repos : 30 s après
la fin d'un programme allé à son terme, 1830,2 s après le départ du profil
standard même arrêté tôt, 3630,2 s après le départ d'une séance manuelle ;
l'acquittement ne tenait pas, tout départ était refusé et il fallait
redémarrer la console.

* **« En cours »** veut dire : tant que le runtime n'a pas constaté la séance
  finie. Il la constate finie quand deux faits sont vrais ensemble : depuis le
  départ, la phase a atteint `DONE` au moins une fois
  (`TrainingRuntime._advance_phase`, constat gardé jusqu'au départ suivant), et
  la consigne en vigueur est 0. C'est le champ `session_over` de l'observation.
* **La phase seule ne suffit pas.** Un runtime devenu silencieux atteint
  `DONE` avec une consigne qu'il ne peut plus reprendre : la règle continue
  alors de juger. (Jusqu'à ANH-185, un verdict arrivé au repos après un
  programme allé à son terme rouvrait une fin de séance, et la phase repassait
  par `RECOVERY` sur une séance finie depuis longtemps : c'était le second cas
  que la phase ne distinguait pas. Il n'existe plus, voir plus bas.)
* **Rien ne change pendant une séance** : même seuil, même action, même
  verrou, au même instant. Un FREEZE verrouillé ne tient plus un bras en
  vitesse au-delà de la fin du programme : la consigne suit la descente du
  programme sous FREEZE, la séance se termine à la durée prévue et la règle
  n'a pas à intervenir
  ([section 7](#7-ce-qui-se-passe-physiquement-à-larrêt)). Elle reste la
  seconde barrière derrière cette garde : un test retire la garde et vérifie
  qu'elle ramène encore à 0, dès l'échéance, un bras tenu en vitesse
  (RAMP_DOWN l'emporte sur FREEZE).
* **Une fin de séance déjà ouverte est jugée sur sa propre échéance**
  ([ANH-185](https://linear.app/anheart/issue/ANH-185/fausses-alertes-autour-de-la-fin-de-seance-fin-ouverte-tard-limite)).
  Toute fin de séance ouverte tard dans un programme (STOP, E-STOP ou verdict
  d'arrêt) rouvre une `RECOVERY` complète, qui finit après l'échéance du
  programme (avec le profil standard, pour une fin ouverte après 1530 s) ; et
  une séance manuelle qui atteint ses 3600 s à grande vitesse met plus de
  30 s à descendre (environ 104 s depuis 1344 tr/min moteur). La règle se
  verrouillait alors sur une fin qui se déroulait comme prévu. Le runtime dit
  maintenant la fin qu'il a ouverte (champ `ending` de l'observation,
  `TrainingRuntime._ending_in_progress`) : l'instant d'ouverture compté depuis
  le départ, la descente attendue et la durée de la récupération. La règle
  retient la plus tardive de l'échéance du programme et de celle de la fin :
  ouverture + descente tant que la consigne n'est pas à 0, ouverture +
  descente + récupération ensuite, plus les 30 s dans les deux cas
  (`SafetySupervisor._overrun_due`).
* **La descente attendue** est celle que la fin a réellement à faire, depuis
  la consigne en vigueur à son ouverture (enregistrée avec la fin,
  `Ending.setpoint`), et non la plus longue que la séance pourrait demander
  (`TrainingRuntime._expected_descent`, calculée une fois, au premier tic qui
  suit l'ouverture). En séance manuelle : la marche aux limites de mouvement
  depuis cette consigne (`ramp_duration`). Dans un programme : la plus longue
  de cette marche, avec l'attente avant son dernier pas (`min_run / slew`),
  et de la rampe de la loi de commande, bornée par `2 × consigne / slew`
  parce qu'elle avance par tr/min entiers et ne perd jamais plus de la moitié
  de son `slew`. Dans les deux cas plus les 4 s de la rampe du variateur.
  Avec les réglages livrés : 4 s pour une fin ouverte bras à l'arrêt, 29,7 s
  depuis 193 tr/min moteur et 40,8 s depuis le plafond du profil (276), où
  les descentes mesurées prennent au plus 17,6 s et 26,0 s ; en séance
  manuelle 24 s depuis 300 tr/min moteur, 107,8 s depuis 1344, 110,8 s depuis
  1380.
* **La règle reste armée.** L'échéance d'une fin ne peut que retarder la
  règle. Une descente qui ne finit pas n'a droit qu'à sa descente attendue :
  pour le profil standard, l'échéance reste 1830 s sauf pour une fin ouverte
  dans les 41 dernières secondes sur un bras encore en rotation, et vaut au
  plus 1900,8 s (fin ouverte à 1830 s au plafond du profil) ; à la limite
  d'une séance manuelle, 3600 s plus la descente depuis la vitesse en vigueur
  plus 30 s (3654 s depuis 300 tr/min moteur, 3738 s depuis 1344). Une fin
  ouverte après le dépassement (plus de 30 s après la durée prévue) ne
  reporte rien : c'est celle que le verdict de la règle ouvre lui-même. Une
  valeur qui n'est pas un nombre fini laisse l'échéance du programme.
* **Un verdict qui arrive sur une séance finie n'ouvre plus de fin de
  séance** (`TrainingRuntime._begin_ending`). Après un programme allé à son
  terme, un E-STOP ou un défaut variateur au repos mettaient le mode à `ARRET`
  et la phase à `RECOVERY` pour toute la récupération du profil, règles de FC
  de nouveau actives. Ils laissent maintenant le mode à `REPOS` et la phase à
  `DONE`, comme après une séance terminée par un STOP. Le verdict reste
  verrouillé, affiché et à acquitter, et refuse tout départ ; la consigne est
  remise à 0 par l'E-STOP comme avant. « Finie » exige une consigne en vigueur
  à 0 : avec une vitesse commandée, une vraie fin de séance s'ouvre.
* **Un verdict levé pendant la séance s'acquitte une fois la séance finie**,
  et l'acquittement tient : la condition n'est plus vraie. Avant la fin
  (mode `ARRET`), l'acquittement est accepté et le verdict revient au tic
  suivant, comme pour toute règle dont la cause est encore là.
* Avec un variateur en défaut, la fin de séance attend le réarmement par
  l'opérateur (le variateur refuse tout autre mot, et ne produit pas de couple)
  et le mode reste `ARRET` : la séance y est pourtant finie pour cette règle
  dès la phase `DONE`, consigne à 0.

Mesures avant et après, et ce que les correctifs ne couvrent pas :
[securite.md, section 8](securite.md#8-une-séance-finie-nest-plus-jugée-sur-sa-durée-anh-181)
et [8.6](securite.md#86-une-alerte-de-fin-de-séance-dit-quelque-chose-de-vrai-anh-185).

**`hr_hard_max` et `hr_critical` en détail : la dernière fréquence utilisable.**
Une lecture fraîche sans FC (fenêtre bruitée, dérivation plate, électrode
décollée, fenêtre que le traitement ne peut pas noter, FC retenue par la
confirmation indépendante) dit qu'on n'a rien pu mesurer. Elle ne dit pas que le cœur est redescendu. Les deux règles de niveau
jugent donc
([ANH-213](https://linear.app/anheart/issue/ANH-213)) :

* la FC de la dernière lecture quand elle en porte une utilisable (qualité
  `good`), sans limite d'âge, comme avant : une lecture réémise par le
  traitement reste jugée tant qu'elle est la dernière ;
* sinon la **dernière FC utilisable**, tant qu'elle a 10 s au plus. C'est
  `hr_stale_freeze_after`, l'âge à partir duquel `hr_stale` déclare la FC
  périmée : une seule définition de « périmé ». Au-delà, la FC est abandonnée
  (une FC d'il y a une minute, ou du passager précédent, n'est celle de
  personne) et la perte du signal revient à `hr_stale`. Cette règle compte
  depuis l'instant de mesure de la dernière FC utilisable fournie au
  superviseur, même dépassée par une lecture sans FC avant le tic ou gardée
  d'avant le départ : l'horloge a donc déjà commencé. Le départ ne sert de
  référence que si aucune utilisable n'a été fournie. Une FC gardée d'avant
  le départ ne laisse plus de silence entre son abandon par les règles de
  niveau et le début de `hr_stale`.

Conséquences :

* **le délai de 5 s du palier dur court à travers les lectures sans FC.** Seule
  une FC utilisable sous le niveau de relâche (palier dur − 5 bpm) le relance.
  Sur un signal qui ne donne une FC qu'une lecture sur cinq, ou quand
  l'électrode se décolle pendant le délai, le verdict tombe 5 s après la
  première lecture au-dessus du palier ;
* **un dépassement mesuré n'est pas effacé par une lecture sans FC.**
  `hr_critical` se déclenche au premier tic sur une lecture critique même si
  une lecture sans FC l'a suivie avant ce tic, et se redéclenche après un
  acquittement tant que cette FC a 10 s au plus ;
* **l'ordre des verdicts quand le signal se perd au-dessus du palier dur** :
  RAMP_DOWN `hr_hard_max` à l'échéance des 5 s, verrouillé ; `hr_stale` suit sa
  propre horloge, FREEZE 10 s, REDUCE 30 s et RAMP_DOWN 60 s après la dernière
  FC utilisable, sans être remise à zéro ni par les lectures sans FC ni par la
  règle de niveau. Le verdict en vigueur reste le premier des deux à avoir
  terminé la séance ;
* **la phrase du verdict le dit** : `heart rate 152 bpm (the last usable
  reading, taken 2.0 s ago; no reading since has carried a rate) has been
  above the hard maximum…`. Sur une FC portée par la dernière lecture, la
  phrase est celle d'avant ;
* **voulu : une seule lecture au-dessus du palier dur, suivie de 5 s sans
  aucune FC, termine la séance.** « Inconnu après un dépassement » est traité
  comme le dépassement. La même lecture suivie d'une FC utilisable sous le
  niveau de relâche ne déclenche rien, comme avant ;
* **voulu : une séance démarrée moins de 10 s après une dernière FC utilisable
  au-dessus d'un palier est jugée sur cette FC**, si rien n'a été mesuré
  depuis. La borne de 10 s ne regarde pas dans quelle séance la FC a été lue.
  Une FC critique vieille de 3 s arrête la nouvelle séance à son premier tic.
  Une FC au-dessus du palier dur vieille de 2 s la termine 5 s après ce
  premier tic : le délai est compté dans la séance, pas depuis la lecture.
  Vieille de 6 s, elle est périmée avant l'échéance et ne déclenche rien ;
  `hr_stale` prend la suite.

Le runtime garde cette dernière lecture utilisable là où arrivent toutes les
lectures (`TrainingRuntime.observe_ecg`) et la donne au superviseur dans le
champ `last_usable_heart_rate` de l'observation. L'observation ne montre
qu'une lecture par tic alors que plusieurs peuvent arriver entre deux tics (le
pont ECG tourne dans sa propre tâche et vide un retard en une fois) : ainsi
la dernière lecture utilisable compte pour les règles de niveau, y compris
si une lecture sans FC l'a suivie avant le tic. Ce champ est une mesure : il
sert aux règles de niveau, mais aussi à `_ingest` pour l'horloge de
`hr_stale` et l'historique des règles de tendance ([5.1](#51-principes)).
La lecture utilisable dépassée compte une fois, à son instant de mesure ;
les utilisables intermédiaires entre deux tics ne sont pas conservées.

Sur le rejeu logiciel de 71 s où chaque utilisable à 1 Hz est suivie d'une
lecture sans FC avant le tic, le changement de `_ingest` supprime les
verdicts parasites : avant, FREEZE à 9,2 s, REDUCE à 29,2 s et fin déclenchée
à 31,8 s (`session_standstill`) ; après, aucun verdict et aucune fin
déclenchée. Ces 31,8 s datent la décision de fin, pas un arrêt physique
observé. Les seuils et délais des règles sont inchangés ; une perte réelle
continue d'escalader au premier tic strictement après 10, 30 et 60 s depuis
la dernière utilisable. Les 67 traces de scénarios restent identiques pour
ce changement de péremption et de tendance.

`SafetyLimits` refuse un délai du palier dur qui ne serait pas plus court que
`hr_stale_freeze_after` : un tel délai ne pourrait pas s'écouler sur un signal
perdu. Ce que la règle ne couvre pas est dans
[securite.md](securite.md#5-le-résiduel-connu) : une FC qui franchit un palier
pendant que le signal est perdu, et la hausse encore permise jusqu'à 2,5 s
après la dernière lecture acceptée par le suiveur de régulation.

**`hr_drop` en détail** (la règle vasovagale). Seules les lectures dont le
numéro de séquence a avancé et dont la qualité est `good` comptent.

* niveau = médiane des 5 dernières lectures ; pic = plus haute médiane glissante
  de 9 dans la fenêtre de 30 s (moins de 9 lectures : pas de jugement) ;
* φ = g commandé maintenant / g le plus haut des 120 dernières secondes, borné à
  [0, 1] (φ = 1 si inconnu) ;
* FC de repos : en programme, mesurée en BASELINE ; en séance manuelle avec une
  personne à bord, dernière lecture utilisable avant le premier mouvement du
  bras, figée dès ce mouvement, jamais remesurée après un arrêt en cours de
  séance, oubliée au départ suivant ; aucune en BENCH (règles `hr_*` éteintes) ;
* sans FC de repos connue : seuil = pic − 25 bpm ;
* programme avec FC de repos : seuil = repos + (pic − repos) × φ − (15 + 10 × φ) ;
* séance manuelle occupée avec FC de repos : le plus haut des deux seuils
  précédents. La règle se déclenche chaque fois qu'un programme se
  déclencherait sur les mêmes lectures, et chaque fois que la chute de 25 bpm
  se déclenchait avant (ANH-101) ;
* la règle se déclenche si niveau ≤ seuil **et** pic − niveau ≥ 15 bpm, et que
  cela tient sur 4 lectures fraîches consécutives.

Sans baisse de charge (HOLD, φ = 1) c'est la règle des 25 bpm en 30 s ; charge
retirée (RECOVERY, φ = 0) elle se déclenche 15 bpm sous la FC de repos. En
séance manuelle occupée, une chute de 25 bpm depuis le pic pendant une baisse
de vitesse termine encore la séance, même sur un retour au calme normal, comme
avant : c'est l'écart assumé. Le verdict dit alors lequel des deux seuils a été
retenu.

### 5.3 Les 6 règles ajoutées par le runtime

| Id | Condition | Action | Verrou |
|---|---|---|---|
| `drive_precommanded` | variateur trouvé en `OPERATION_ENABLED` (au départ) ou en marche/rotation au repos, sans séance | QUICK_STOP (consigne 0, marche gardée) | oui |
| `enable_unconfirmed` | le mot qui active l'étage de sortie a pu partir sans réponse | QUICK_STOP | oui |
| `disable_refused` | le variateur refuse 5 fois de suite (`disable_attempts`) les mots d'arrêt à l'arrêt confirmé | RAMP_DOWN si `SHUTDOWN` direct a réussi ; GO_SILENT sinon | oui |
| `tick_exception` | une exception dans le tic | GO_SILENT | oui, définitif |
| `sto_open` | lecture STO `OPEN` quand un mouvement est possible : séance armée à toute phase, marche présente, arbre tournant, vitesse inconnue ou relevé variateur ancien ; sans lecture qui la montre, arrêt ou non : statut frais `SWITCH_ON_DISABLED`, lu après le départ, alors que la console tient la marche et hors suite d'un défaut ou d'une tentative de réarmement, suite qui prend fin au prochain armement réussi ou à la lecture d'un autre état (ouverture déduite de l'état du variateur) ; après un arrêt pendant lequel un mouvement était possible : lecture `OPEN`, même au repos, jusqu'à une lecture `READY` postérieure | QUICK_STOP, consigne zéro dans ce tic ; le matériel a déjà coupé le couple | oui ; l'acquittement exige une lecture `READY` faite après l'instant du verrou et après le dernier tic qui a retenu les lectures |
| `sto_unreadable` | source configurée, preuve positive de mouvement (séance armée à toute phase, marche tenue par ce runtime, ou statut frais en rotation/`OPERATION_ENABLED`), aucune lecture STO réussie depuis plus de `STO_STALE_AFTER` (2 s) de contrôle progressant, ou jamais | RAMP_DOWN, arrêt contrôlé | oui |

Les deux règles STO sont jugées avant le calcul de consigne. Un échec de
lecture isolé rend `UNKNOWN` et refuse un départ, mais ne termine pas une
séance tant que le budget de 2 s n'est pas épuisé. Une lecture `OPEN`
déclenche immédiatement `sto_open`. Au repos sans séance et avec arbre
observé immobile, aucun verrou STO : seul le départ est refusé tant que la
chaîne n'est pas prête. L'exception est la première lecture qui suit un arrêt
pendant lequel la lecture a été retenue alors qu'un mouvement était possible :
`OPEN` y verrouille `sto_open` même au repos, faute d'avoir pu lire la chaîne
pendant cet arrêt (section 2.2). Le mot d'état du variateur verrouille aussi
`sto_open`, arrêt ou non, quand aucune lecture ne montre l'ouverture (section
2.2). À sévérité égale, le premier verrou du runtime garde son nom et son
instant (par exemple `drive_precommanded`) ; il continue de refuser tout
départ. Pendant la roue libre d'un variateur en défaut, une ouverture plus
courte que l'intervalle de lecture n'est pas vue ; le verrou `drive_fault`
tient.

Au démarrage, variateur absent ou hors tension, une vitesse inconnue seule
ne lève pas `sto_unreadable` si ce processus n'a ni armé une séance ni tenu
la marche. La lecture `UNKNOWN` refuse le départ avec la raison STO, sans
acquittement à demander ; la panne sans trame au repos reste réessayable.
`NOT_CONFIGURED` ne lève jamais `sto_unreadable` : il n'y a aucune lecture
configurée à perdre, et le pré-vol refuse déjà tout armement. Une lecture
`OPEN` réussie conserve sa règle, y compris avec une vitesse inconnue.

Le sondage STO exige un lien acquis par le runtime, au repos ou en séance :
aucune lecture avant le premier `open()` réussi ni pendant une panne au repos
où le lien n'est plus acquis. Chaque lecture consomme la permission d'un tic
de contrôle terminé, valable jusqu'à l'instant prévu du tic suivant ;
plusieurs tics ne cumulent pas de permissions (section 2.2). La garde est
évaluée juste avant la lecture. Si seul le contrôle cale et que la boucle
asyncio reste vivante, au plus une nouvelle lecture part, dans la fenêtre qui
suit le dernier tic terminé, en plus de l'unique lecture déjà en vol ; aucune
ne part pendant la pause elle-même. Au plus deux trames STO peuvent donc
suivre ce tic, puis plus aucune ; le ttO peut expirer.
La garde respecte aussi `GO_SILENT` et la libération de la liaison.
La tâche attend chaque lecture avant la suivante ; une seule lecture déjà en
vol peut encore aboutir lors du passage en silence ou de la fermeture. Ensuite
le cache vieillit simplement vers `UNKNOWN`, sans rafraîchir le `ttO`.

`loop_stall` reste seul juge d'un écart entre tics dépassant sa borne existante.
Le runtime ne déduit cet intervalle du budget de fraîcheur STO que si aucune
tentative postérieure à la dernière réussite n'est en échec ou en suspens. Il
déduit de même, sous la même condition, l'intervalle qui suit un tic laissant
un arrêt en cours : la console ne lit pas pendant un arrêt (section 2.2).
Aucune lecture ne part pendant une pause : la permission du dernier tic expire
à l'instant prévu du tic suivant, si bien qu'une réussite suit normalement le
tic précédent de moins d'une période de contrôle. Dès qu'une lecture commence,
aucune nouvelle déduction n'est donc accordée avant une réussite. Une réussite
remet la déduction à zéro ; seule la partie d'un intervalle après cette
réussite peut être déduite. Le crédit déjà acquis reste valable jusqu'à la
réussite suivante. Une pause sans tentative en échec ni en suspens conserve
ainsi `loop_stall` seul ; la lecture reprend juste après le premier tic
terminé après la reprise. La lecture affichée continue à vieillir en temps
réel et peut être `UNKNOWN` pendant cette pause ou cet arrêt.

La borne exacte est le premier tic autorisant les lectures où l'âge depuis la
dernière réussite, moins la déduction acquise D, dépasse `STO_STALE_AFTER`
(2 s). D est la somme des portions d'intervalles excusées (`loop_stall`, ou
arrêt en cours) avant la première tentative non résolue, sans tentative
pendant ces portions.
Sans déduction antérieure, la détection arrive au plus tard 2 s plus
un intervalle de tic après cette réussite, pauses comprises. Sinon, la borne
depuis cette réussite est 2 s + D + un intervalle de tic. Dès la première
tentative sans réussite suivante, D ne peut plus croître : la détection arrive
au plus tard 2 s plus un intervalle de tic après le début de cette tentative,
en comptant aussi les pauses et les arrêts dans cet intervalle. Une pause ou
un arrêt avec une lecture échouée ou en suspens peut donc ajouter
`sto_unreadable / RAMP_DOWN` au verdict en cours. Si le lien lui-même ne répond plus, les règles de perte de
communication dominent. Aucune nouvelle constante de durée n'est introduite.

Tout acquittement, même pour un autre verrou, est refusé tant que la lecture
STO n'est pas `READY` (`StoNotReady`, HTTP 409). La refermeture de la chaîne
ne lève aucun verrou. Après acquittement nommé accepté, la séance terminée
ne reprend pas : il faut un nouveau départ, avec toutes les portes ci-dessus.

Ces verrous vivent dans le runtime, pas dans le plancher du superviseur.
Depuis le 11 octobre 2026, `GET /api/status` les rapporte comme ceux du
superviseur : `standing` et `floor` y sont ceux du runtime
(`TrainingRuntime.standing`, `.floor`), le plus sévère des deux auteurs, et
`silenced` nomme le verdict verrouillé qu'un `GO_SILENT` a remplacé, quel
qu'en soit l'auteur (`SafetySupervisor.silenced`, `TrainingRuntime.silenced`).
Ces lectures ne décident rien : la boucle ne lit ni `silenced` ni `floor`.
Détail des champs : [console-locale.md, section 14](console-locale.md#14-référence-des-routes-http-et-websocket).

Les règles `presence_*` de la caméra sont décrites en [section 10](#10-la-caméra-présence).

### 5.4 Réarmement d'un défaut variateur

`/api/drive/fault-reset` → `TrainingRuntime.fault_reset`. Jamais automatique.
Refusé (message entre parenthèses, tel qu'affiché) :

* si un mouvement est encore commandé (« reset refuse : mouvement encore commande ») ;
* si un autre verdict que `drive_fault` attend un acquittement (« reset refuse : acquitter d'abord le verdict … ») ;
* si le variateur n'est pas en FAULT (« reset refuse : aucun defaut a acquitter ») ;
* si l'arbre tourne encore (« reset refuse : l'arbre tourne encore ») ;
* si le défaut n'est pas réarmable, ou si le code n'a pas été lu ou est inconnu
  (« reset refuse : defaut … non rearmable depuis la console : couper
  l'alimentation du variateur et inspecter »).

Sinon : `FAULT_RESET`, puis `SHUTDOWN` 0,2 s plus tard. Rien n'est mis sous
tension ; le départ suivant réarme tout depuis zéro. Le verdict `drive_fault`
s'acquitte **après** le réarmement.

---

## 6. Les défauts du variateur (table LFT)

`LFT_FAULT_CODES` suit l'énumération du registre LFT **de l'ATV320 lui-même** :
la liste `LFT` de la feuille « Enumerations » du fichier Schneider Electric
**NVE41316, « ATV320 - Communication Parameters », V3.5 du 3 janvier 2022**.
Le registre lu est le paramètre LFT (« Last fault occurred », adresse logique
16#1BD1 = 7121, feuille « Parameters ») : c'est le seul registre de défaut que
lit le pilote (`motor/atv320.py`), et seulement quand le mot d'état dit FAULT.
La liste compte **60 défauts plus `nOF`** (LFT = 0, « aucun défaut mémorisé »).
Un code absent de la table se lit `UNKNOWN`, avec son numéro, et n'est jamais
réarmable depuis la console.

Les 60 mnémoniques sont exactement les 60 codes d'erreur du chapitre
« Diagnostics and Troubleshooting » du manuel de programmation de l'ATV320,
**NVE41295.06 (04/2025, logiciel du variateur V3.5IE46)**. C'est ce chapitre
(« How To Clear the Error Codes? », page 403) qui dit comment chaque défaut
s'efface : voir [6.3](#63-réarmement--jamais-plus-permissif-que-le-manuel).

Les deux fichiers sont des documents de Schneider Electric : ils ne sont **pas**
dans le dépôt. Ils ont été téléchargés le 10 octobre 2026.

| Document | Fichier et empreinte SHA-256 | Page du document |
|---|---|---|
| NVE41316, V3.5, 3 janvier 2022 | `ATV320_CommunicationParameters_NVE41316_V3.5.xlsx`, `6417bc9f0b302ec79b11ac08e12b250e54561b7e048954bcfdc444eb9573f5d0` | <https://www.se.com/uk/en/download/document/NVE41316/> |
| NVE41295, version 06, 04/2025 | `ATV320_Programming_Manual_EN_NVE41295_06.pdf`, `f5e9bb48167a2787e3186b37a3878e57777debd814ff280b781ecc9271d6d7d5` | <https://www.se.com/uk/en/download/document/NVE41295/> |

Adresse de téléchargement de chaque fichier :
`https://download.schneider-electric.com/files?p_Doc_Ref=NVE41316&p_enDocType=EDS%2C+GSD&p_File_Name=ATV320_CommunicationParameters_NVE41316_V3.5.xlsx`
et
`https://download.schneider-electric.com/files?p_Doc_Ref=NVE41295&p_enDocType=User+guide&p_File_Name=ATV320_Programming_Manual_EN_NVE41295_06.pdf`.

**Tout défaut arrête la machine de la même façon** : la règle `drive_fault` se
verrouille sur l'état FAULT quel que soit le code. Le code ne décide que du
message affiché et de la possibilité d'un réarmement depuis la console.
`tests/test_drive_faults_complete.py` le prouve pour chaque entrée de la table,
sur la vraie console avec le variateur simulé :

* aucune valeur du registre autre que 0 ne se lit « aucun défaut », et un mot
  d'état en FAULT avec LFT = 0 arrête et verrouille comme un autre ;
* après le défaut, la console n'écrit plus aucun mot de commande (ni
  `FAULT_RESET`, ni `ENABLE_OPERATION`) et sa consigne ne fait que descendre
  jusqu'à 0 ;
* le réarmement demandé par l'opérateur n'est envoyé que pour un défaut
  réarmable ; envoyé ou refusé, il ne remet aucun couple et le verdict reste
  verrouillé ;
* si le variateur quitte l'état FAULT de lui-même (les neuf défauts que le
  manuel dit effacés « dès que leur cause disparaît », dont `USF`), la console
  ne réarme rien, garde son verdict et refuse tout départ jusqu'à un
  acquittement nommé.

### 6.1 La table

Table tirée de `LFT_FAULT_CODES` et de `DriveFault.spec` (22 défauts
réarmables, 38 non réarmables, plus `nOF` et `UNKNOWN`), et tenue égale au
code ligne à ligne par `tests/test_drive_faults_complete.py` : code, membre,
catégorie, réarmement et texte affiché. Le script qui l'a d'abord produite
n'est pas dans le dépôt ; une modification d'un côté seul fait échouer le
test. La colonne « Signification » est le texte exact affiché à
l'opérateur, tel qu'il est écrit dans le code (sans accents). Le fichier
NVE41316 écrit les codes en capitales (`CRF1`) ; la table les écrit comme
l'afficheur à quatre caractères du variateur (`CrF1`).

| LFT | Mnemonique | Membre `DriveFault` | Categorie | Rearmable depuis la console | Signification (texte affiche) |
|---:|---|---|---|---|---|
| 0 | `nOF` | `NO_FAULT_STORED` | aucun | non | aucun defaut memorise (LFT = 0). Si le mot d'etat indique un defaut en meme temps, les deux sont en desaccord : le mot d'etat fait foi. |
| 2 | `EEF1` | `CONTROL_EEPROM` | materiel variateur | non | memoire EEPROM de controle defaillante : couper l'alimentation, verifier la configuration ; remplacer le variateur si le defaut persiste. |
| 3 | `CFF` | `INCORRECT_CONFIG` | configuration | non | configuration incorrecte (carte changee ou parametres incoherents) : ne pas relancer, verifier et recharger la configuration mise en service. |
| 4 | `CFI` | `INVALID_CONFIG` | configuration | non | configuration invalide transferee au variateur : recharger la configuration mise en service avant tout redemarrage. |
| 5 | `SLF1` | `MODBUS_COMM_LOSS` | communication | oui | perte de communication Modbus : le variateur n'entendait plus la console et a applique son arret ttO. Verifier le cable RJ45/RS485 et la liaison 19200 8E1. |
| 6 | `ILF` | `INTERNAL_COM_LINK` | materiel variateur | non | liaison interne du variateur (carte option) en defaut : couper l'alimentation et verifier la carte option. |
| 7 | `CnF` | `COM_NETWORK` | communication | oui | defaut du reseau de communication (carte de communication) : verifier le reseau, puis acquitter. |
| 8 | `EPF1` | `EXTERNAL_FAULT_INPUT` | externe | oui | defaut externe signale par une entree logique ou un bit : trouver et lever la cause externe avant d'acquitter. |
| 9 | `OCF` | `OVERCURRENT` | moteur | non | surintensite en sortie : declenchement instantane. Suspecter un blocage mecanique ou un bobinage en court-circuit ; ne pas rearmer sans inspection. |
| 10 | `CrF1` | `PRECHARGE` | materiel variateur | non | defaut du circuit de precharge du bus continu : couper l'alimentation ; defaut materiel du variateur. |
| 11 | `SPF` | `SPEED_FEEDBACK_LOSS` | retour vitesse | non | perte du retour vitesse : la vitesse mesuree n'est plus fiable. Verifier le capteur et son cablage avant tout redemarrage. |
| 12 | `AnF` | `LOAD_SLIPPING` | charge | non | glissement de charge : la vitesse mesuree ne suit plus la frequence de sortie. Ne pas rearmer : couper l'alimentation, inspecter la mecanique entrainee et le retour vitesse. |
| 16 | `OHF` | `DRIVE_OVERHEAT` | thermique | oui | surchauffe du variateur : laisser refroidir, verifier la ventilation et la temperature ambiante avant d'acquitter. |
| 17 | `OLF` | `MOTOR_OVERLOAD` | thermique | oui | surcharge thermique du moteur : laisser refroidir. Des declenchements repetes signifient une charge trop forte, pas un seuil faux. |
| 18 | `ObF` | `DC_BUS_OVERVOLTAGE` | alimentation | oui | surtension du bus continu au freinage : le variateur est en roue libre, le bras ralentit sans controle. Allonger la rampe de deceleration, ne jamais la raccourcir. |
| 19 | `OSF` | `MAINS_OVERVOLTAGE` | alimentation | oui | surtension du reseau d'alimentation : verifier la tension secteur avant d'acquitter. |
| 20 | `OPF1` | `OUTPUT_PHASE_LOSS` | moteur | non | perte d'une phase moteur en sortie : verifier le cable moteur et le couplage avant tout redemarrage. |
| 21 | `PHF` | `INPUT_PHASE_LOSS` | alimentation | oui | perte d'une phase d'alimentation : verifier l'alimentation et les fusibles avant d'acquitter. |
| 22 | `USF` | `UNDERVOLTAGE` | alimentation | oui | sous-tension secteur : l'alimentation a chute ou a ete coupee. Le moteur ralentit seul ; verifier l'alimentation avant de redemarrer. |
| 23 | `SCF1` | `MOTOR_SHORT_CIRCUIT` | moteur | non | court-circuit moteur : ne pas rearmer. Trouver le court-circuit (cable, bornier, bobinage) d'abord. |
| 24 | `SOF` | `OVERSPEED` | retour vitesse | non | survitesse : le moteur a depasse sa vitesse maximale. Inspecter la mecanique et la configuration avant tout redemarrage. |
| 25 | `tnF` | `AUTO_TUNING` | configuration | non | echec de l'auto-reglage : refaire la mise en service moteur avant toute seance. |
| 26 | `InF1` | `RATING_ERROR` | materiel variateur | non | calibre du variateur incoherent : defaut interne, couper l'alimentation et contacter la maintenance. |
| 27 | `InF2` | `POWER_CALIBRATION` | materiel variateur | non | carte de puissance incompatible ou non calibree : defaut interne, couper l'alimentation. |
| 28 | `InF3` | `INTERNAL_SERIAL_LINK` | materiel variateur | non | liaison serie interne en defaut : defaut interne, couper l'alimentation. |
| 29 | `InF4` | `INTERNAL_MFG_AREA` | materiel variateur | non | zone de fabrication interne invalide : defaut interne, contacter la maintenance. |
| 30 | `EEF2` | `POWER_EEPROM` | materiel variateur | non | memoire EEPROM de puissance defaillante : couper l'alimentation ; remplacer le variateur si le defaut persiste. |
| 32 | `SCF3` | `GROUND_SHORT_CIRCUIT` | moteur | non | court-circuit a la terre : ne pas rearmer, danger electrique. Inspecter l'isolement du moteur et du cable. |
| 33 | `OPF2` | `THREE_PHASE_LOSS` | moteur | non | perte des trois phases moteur : moteur deconnecte ou contacteur ouvert. Verifier le cablage avant tout redemarrage. |
| 34 | `COF` | `CANOPEN_COMM_LOSS` | communication | oui | perte de communication CANopen : verifier le bus, puis acquitter. |
| 35 | `bLF` | `BRAKE_CONTROL` | frein | non | defaut de commande du frein : inspecter le frein et sa commande avant tout redemarrage. |
| 38 | `EPF2` | `EXTERNAL_FAULT_COM` | externe | oui | defaut externe signale par le reseau de communication : lever la cause avant d'acquitter. |
| 41 | `brF` | `BRAKE_FEEDBACK` | frein | non | retour du contact de frein incoherent : inspecter le frein avant tout redemarrage. |
| 42 | `SLF2` | `PC_COMM_LOSS` | communication | oui | perte de communication avec le logiciel PC : verifier la liaison, puis acquitter. |
| 44 | `SSF` | `TORQUE_CURRENT_LIMIT` | charge | oui | limitation de couple ou de courant prolongee : verifier que rien ne freine le bras avant d'acquitter. |
| 45 | `SLF3` | `HMI_COMM_LOSS` | communication | oui | perte de communication avec le terminal : verifier le terminal, puis acquitter. |
| 49 | `PtFL` | `PTC_PROBE` | thermique | oui | defaut de la sonde PTC sur LI6 : verifier la sonde et son cablage. |
| 50 | `OtFL` | `PTC_OVERHEAT` | thermique | oui | surchauffe detectee par la sonde PTC du moteur : laisser refroidir avant d'acquitter. |
| 51 | `InF9` | `INTERNAL_CURRENT_MEASURE` | materiel variateur | non | mesure de courant interne en defaut : defaut interne, couper l'alimentation. |
| 52 | `InFA` | `INTERNAL_MAINS_CIRCUIT` | materiel variateur | non | circuit d'entree interne en defaut : defaut interne, couper l'alimentation. |
| 53 | `InFb` | `INTERNAL_THERMAL_SENSOR` | materiel variateur | non | capteur thermique interne en defaut : defaut interne, couper l'alimentation. |
| 54 | `tJF` | `IGBT_OVERHEAT` | thermique | oui | surchauffe des IGBT : laisser refroidir, reduire la charge ; des declenchements repetes signalent un probleme. |
| 55 | `SCF4` | `IGBT_SHORT_CIRCUIT` | materiel variateur | non | court-circuit IGBT : defaut materiel grave, ne pas rearmer. |
| 56 | `SCF5` | `MOTOR_SHORT_CIRCUIT_2` | moteur | non | court-circuit en sortie du variateur : ne pas rearmer, inspecter le cable et l'isolement du moteur. |
| 58 | `FCF1` | `OUTPUT_CONTACTOR_STUCK` | materiel variateur | non | contacteur de sortie colle : ne pas rearmer, faire intervenir la maintenance. |
| 59 | `FCF2` | `OUTPUT_CONTACTOR_OPEN` | materiel variateur | non | contacteur de sortie reste ouvert : verifier le contacteur avant tout redemarrage. |
| 64 | `LCF` | `INPUT_CONTACTOR` | alimentation | non | defaut du contacteur de ligne : verifier le contacteur avant tout redemarrage. |
| 67 | `HdF` | `IGBT_DESATURATION` | materiel variateur | non | desaturation IGBT (court-circuit en sortie) : defaut materiel grave, ne pas rearmer. |
| 68 | `InF6` | `INTERNAL_OPTION` | materiel variateur | non | carte option interne en defaut : couper l'alimentation, verifier la carte. |
| 69 | `InFE` | `INTERNAL_CPU` | materiel variateur | non | defaut du processeur interne : couper l'alimentation ; si le defaut revient, le variateur est defaillant. |
| 71 | `LFF3` | `AI3_CURRENT_LOSS` | entree analogique | oui | perte du signal 4-20 mA sur AI3 : verifier le capteur et son cablage. |
| 73 | `HCF` | `CARDS_PAIRING` | configuration | non | appairage des cartes incorrect : verifier les cartes et la configuration. |
| 76 | `dLF` | `LOAD_FAULT` | charge | oui | defaut de charge dynamique : verifier la mecanique entrainee avant d'acquitter. |
| 77 | `CFI2` | `BAD_CONFIG_TRANSFER` | configuration | non | transfert de configuration invalide : recharger la configuration mise en service. |
| 99 | `CSF` | `CHANNEL_SWITCH` | configuration | oui | defaut de commutation de canal de commande : verifier la configuration des canaux. |
| 100 | `ULF` | `PROCESS_UNDERLOAD` | charge | oui | sous-charge du process : le moteur ne rencontre plus la charge attendue (accouplement ?). Inspecter avant d'acquitter. |
| 101 | `OLC` | `PROCESS_OVERLOAD` | charge | oui | surcharge du process : quelque chose freine le bras. Inspecter avant d'acquitter. |
| 105 | `ASF` | `ANGLE_ERROR` | retour vitesse | non | erreur d'angle (moteur synchrone) : refaire le reglage moteur. |
| 107 | `SAFF` | `SAFETY_FUNCTION` | securite (STO) | non | defaut d'une fonction de securite integree : ne pas rearmer, faire controler la chaine de securite. |
| 108 | `FbE` | `FUNCTION_BLOCK` | configuration | non | erreur des blocs fonction (programme embarque du variateur) : ne pas relancer, verifier la configuration mise en service. |
| 109 | `FbES` | `FUNCTION_BLOCK_STOP` | configuration | non | blocs fonction (programme embarque du variateur) arretes alors que le moteur tournait : ne pas relancer, verifier la configuration mise en service. |
| autre | `?` | `UNKNOWN` | non identifie | non | code de defaut non reconnu : lire le code affiche sur le variateur et le rechercher dans son manuel. Ne pas rearmer depuis la console. |

### 6.2 Ce qui a changé en passant de l'ATV32 à l'ATV320

Jusqu'au 10 octobre 2026, la table reprenait les 66 défauts de l'énumération
de l'ATV32 (fichier « ATV32_communication_parameters »), parce que le fichier
de l'ATV320 n'avait pas pu être obtenu. Comparaison valeur par valeur, 0
compris (61 valeurs dans le document, 67 dans l'ancienne table) :

| Constat | Nombre | Valeurs |
|---|---:|---|
| Dans les deux, même nom et même sens | 56 | toutes les autres |
| Dans les deux, nom ou sens différent | 4 | 10, 56, 108, 109 |
| Dans le document, absente de la table : **ajoutée** | 1 | 12 |
| Dans la table, absente du document : **retirée** | 7 | 1, 31, 43, 46, 57, 61, 66 |

Les cinq valeurs ajoutées ou modifiées :

| LFT | Avant | Maintenant | Catégorie | Réarmable depuis la console | Ce que dit le manuel NVE41295.06 |
|---:|---|---|---|---|---|
| 12 | absente (lue `UNKNOWN`) | `AnF`, `LOAD_SLIPPING`, « [Load slipping] » : la vitesse mesurée ne suit plus la fréquence de sortie | charge | non | coupure d'alimentation exigée |
| 10 | `CrF` | `CrF1`, même défaut de précharge | matériel variateur | non (inchangé) | coupure d'alimentation exigée |
| 56 | `SCF5`, « court-circuit moteur (detection a la mise sous tension) » | `SCF5`, « court-circuit en sortie du variateur » : la précision entre parenthèses n'est pas dans les documents de l'ATV320 | moteur | non (inchangé) | réarmable ; la console reste plus stricte |
| 108 | `FbE`, `FIELDBUS`, défaut du module de bus de terrain, communication, réarmable | `FbE`, `FUNCTION_BLOCK`, « Function block error » : erreur des blocs fonction, le programme embarqué du variateur | configuration | **non, choix prudent** | s'efface quand sa cause disparaît |
| 109 | `FbES`, `FIELDBUS_STOP`, arrêt sur défaut du bus de terrain, communication, réarmable | `FbES`, `FUNCTION_BLOCK_STOP`, « Function block stop error » : blocs fonction arrêtés alors que le moteur tournait | configuration | **non, choix prudent** | réarmable |

**Choix prudents, à confirmer par le responsable produit.** Pour `FbE` et
`FbES`, le manuel permettrait un réarmement. La console le refuse : le sens de
ces deux codes vient de changer, et un programme embarqué qui échoue ou
s'arrête met en doute la configuration du variateur, comme `CFF` et `CFI`, que
la console ne réarme pas non plus. Les rendre réarmables est une décision, à
écrire dans `STRICTER_THAN_THE_MANUAL` du test de complétude.

Les sept valeurs retirées :

| LFT | Nom dans l'énumération de l'ATV32 | Ancien sens | Ancienne politique |
|---:|---|---|---|
| 1 | `InF` | erreur de calibration interne | non réarmable |
| 31 | `SCF2` | court-circuit impédant en sortie | non réarmable |
| 43 | `ECF` | accouplement du codeur | non réarmable |
| 46 | `PrF` | fonction de sécurité STO (suppression de puissance) | non réarmable |
| 57 | `SrF` | délai de couple dépassé | réarmable |
| 61 | `AI2F` | entrée analogique AI2 | réarmable |
| 66 | `dCF` | courant différentiel | non réarmable |

Pourquoi les retirer : aucune des sept n'est dans la liste LFT de NVE41316 V3.5,
et aucun de ces sept noms n'est un code d'erreur du manuel NVE41295.06 (`InF`,
`SCF2`, `ECF`, `PrF` et `SrF` n'y figurent nulle part ; `AI2F` et `dCF` n'y
sont que les codes de réglages sans rapport : un filtre d'entrée analogique,
un diviseur de rampe, un menu d'affichage). La règle de la table est simple :
elle ne nomme que ce que les documents de l'ATV320 listent, et une valeur qui
n'y est pas, ces sept comprises, se lit comme un code inconnu. Même arrêt, même
verrouillage, le numéro affiché, le renvoi à l'afficheur du variateur et à son
manuel, aucun réarmement depuis la console. Si l'une d'elles est un jour
relevée au banc, la noter avec le mnémonique affiché par le variateur : ce sera
une donnée que les documents ne donnent pas.

### 6.3 Réarmement : jamais plus permissif que le manuel

Le manuel NVE41295.06 range chaque défaut dans l'une de quatre colonnes
(page 403). La colonne « Réarmable » de la table est la politique de cette
machine ; elle n'est jamais plus permissive que le manuel, et un test le
vérifie code par code.

| Ce que dit le manuel | Codes | Ce que fait la console |
|---|---|---|
| Coupure d'alimentation exigée (22) | `AnF`, `ASF`, `bLF`, `brF`, `CrF1`, `EEF1`, `EEF2`, `FCF1`, `HdF`, `ILF`, `InF1`, `InF2`, `InF3`, `InF4`, `InF6`, `InF9`, `InFA`, `InFb`, `InFE`, `SAFF`, `SOF`, `SPF` | jamais réarmable |
| Coupure d'alimentation, sauf si [Extended Fault Reset] `HRFC` vaut [Yes] (réglage d'usine : [No]) (3) | `OCF`, `SCF1`, `SCF3` | jamais réarmable |
| Réarmable par un reset, ou par le redémarrage automatique s'il est activé (26) | `CnF`, `COF`, `EPF1`, `EPF2`, `FbES`, `FCF2`, `LCF`, `LFF3`, `ObF`, `OHF`, `OLF`, `OLC`, `OPF1`, `OPF2`, `OSF`, `OtFL`, `PtFL`, `SCF4`, `SCF5`, `SLF1`, `SLF2`, `SLF3`, `SSF`, `tJF`, `tnF`, `ULF` | 18 réarmables ; **refusé** pour `FbES`, `FCF2`, `LCF`, `OPF1`, `OPF2`, `SCF4`, `SCF5`, `tnF` |
| Effacé par le variateur dès que sa cause disparaît (9) | `CFF`, `CFI`, `CFI2`, `CSF`, `dLF`, `FbE`, `HCF`, `PHF`, `USF` | 4 réarmables (`CSF`, `dLF`, `PHF`, `USF`) ; **refusé** pour `CFF`, `CFI`, `CFI2`, `FbE`, `HCF` |

Trois remarques tirées du même manuel :

* Il ne dit pas partout la même chose de quelques codes. Le tableau de la
  page 403 range `ASF`, `brF`, `SOF` et `SPF` sous « coupure d'alimentation »
  tout en notant qu'ils s'effacent aussi par l'entrée de reset, comme `tnF`, et
  leurs fiches les disent réarmables. La page 327 cite `InF9`, `InFA` et `InFb`
  parmi les défauts effaçables à la main, alors que leurs fiches exigent une
  coupure. La console retient chaque fois la lecture la plus stricte : non
  réarmable.
* Neuf défauts s'effacent seuls, dont `USF` (sous-tension) et `PHF` (perte de
  phase). Le variateur quitte alors l'état FAULT sans que personne ne le
  demande. Cela ne relance rien : le verdict `drive_fault` est celui de la
  console, il reste verrouillé jusqu'à un acquittement nommé, et un départ
  réarme tout depuis zéro.
* Le variateur a sa propre fonction de redémarrage automatique, [Auto Fault
  Reset] `ATR`, désactivée en réglage d'usine ([No]). Le logiciel ne la relit
  pas : à contrôler au clavier, comme `ttO` et `SLL`
  ([section 7](#7-ce-qui-se-passe-physiquement-à-larrêt)).

### 6.4 Vérification au banc de trois défauts réels (procédure prête, non réalisée)

> **Non réalisée.** Rien de ce qui suit n'a été fait sur la machine. La table
> ci-dessus vient des documents du constructeur et n'a été exercée que sur le
> variateur simulé. Seule observation réelle à ce jour : LFT = 5 lu après une
> perte de liaison Modbus. Cette vérification revient au responsable produit,
> au banc. Le tableau de résultats, à la fin, est vide.

**But.** Provoquer trois défauts sans danger, capsule vide, et vérifier pour
chacun le code lu, l'arrêt, le verrouillage et le message de l'opérateur.

**Conditions pour les trois essais.**

* **Personne dans la capsule, personne dans la zone balayée par le bras.**
* **Deux personnes, pas moins.**
  * La première reste **au sectionneur** (ou au disjoncteur) du variateur, la
    main dessus, du départ du bras à son arrêt complet. Elle regarde le bras et
    l'afficheur du variateur. Elle coupe l'alimentation sans attendre l'accord
    de personne si le bras ne ralentit pas dans le délai prévu, ou si quoi que
    ce soit repart. **Le STO du variateur est ponté** : cette coupure est le
    seul moyen indépendant du logiciel de retirer le couple.
  * La seconde est **à la console**. Elle conduit la séance, annonce à voix
    haute chaque geste avant de le faire, provoque le défaut des essais 1 et 3,
    chronomètre et remplit les tableaux. À l'essai 2, c'est la première qui
    provoque le défaut, sur l'annonce de la seconde.
* **Vitesse imposée : 3 tr/min au bras, pour les trois essais.** La séance se
  lance comme la
  [séance manuelle de banc du guide de la console (§13.2)](guides/guide-console-locale.md#132-séance-manuelle-de-banc-à-27-trmin).
  Le guide l'écrit pour 27 tr/min : ici la cible est 3 tr/min (trois clics sur
  **+1 tr/min** donnent 3,10) et le plafond `MOTOR_MAX_RPM` reste à sa valeur
  par défaut.
* Aucun outil de banc en même temps que la console
  ([pi-image.md](pi-image.md#outils-de-banc-et-de-diagnostic--arrêter-le-service-dabord)).
* Avant de commencer, relever au clavier du variateur et noter dans le tableau
  des réglages ci-dessous. Un réglage qui n'a pas la valeur attendue arrête la
  campagne, à la seule exception écrite dans la ligne `SLL` : on ne le corrige
  pas « pour l'essai » sans le noter.

| Réglage du variateur (menu) | Attendu | Relevé |
|---|---|---|
| Version du logiciel du variateur, menu [Identification] `OID-` | à comparer à V3.5, la version des documents utilisés. Ce menu n'est accessible que sur le **terminal graphique** (manuel, page 26) : ce terminal est nécessaire. Sans lui, écrire « non relevée » : NVE41316 liste bien un paramètre en lecture seule, `VDP` (« Drive software version », adresse logique 16#0CE6 = 3302), mais aucun outil du dépôt ne le lit et son codage n'y est pas décrit | |
| [ModbusTimeout] `ttO`, délai de perte Modbus | la valeur de mise en service (réglage d'usine : 10,0 s ; le simulateur suppose 3 s) | |
| [Modbus Error Resp] `SLL`, réaction à la perte Modbus | attendu : [Ramp stop], la rampe sur laquelle compte la [section 7](#7-ce-qui-se-passe-physiquement-à-larrêt). [Freewheel Stop], le réglage d'usine, déclenche aussi `SLF1` : s'il est trouvé, l'essai 1 se fait et l'écart est noté. **Essai 1 interdit** sous [Ignore], [Configured Stop], [Fallback Speed] ou [Speed maintained], et sous toute autre valeur ou une valeur illisible, notée telle qu'affichée | |
| [Auto Fault Reset] `ATR`, redémarrage automatique | [No] (réglage d'usine) | |
| [Fault Reset Assign] `RSF`, entrée de reset de défaut | à noter (réglage d'usine : [No]) | |
| [Extended Fault Reset] `HRFC`, reset étendu | [No] (réglage d'usine) | |
| [Undervoltage Resp] `USB`, réaction à la sous-tension | [Error Triggered] (réglage d'usine) | |
| [Ext Error assign] `ETF`, [Ext Error Condition] `LET`, [Ext Error Resp] `EPL`, défaut externe | à noter avant modification (réglages d'usine : [No], [Active high], [Freewheel Stop]) | |

**Essai 1 : perte de la liaison Modbus (`SLF1`, LFT 5).**

**Précondition.** `SLL` a été lu au clavier **avant** l'essai (tableau
ci-dessus). L'essai ne se fait sous **aucune** de ces quatre valeurs : [Ignore],
[Configured Stop], [Fallback Speed], [Speed maintained], ni sous une valeur que
ce tableau ne cite pas ou qu'on ne sait pas lire. D'après le manuel
(pages 349 et 350), sous aucune d'elles le variateur ne s'arrête sur le défaut
`SLF1` : la première ne surveille plus la liaison ; sous la deuxième, il
s'arrête sans défaut et se tient prêt à repartir dès que la communication
revient ; sous les deux dernières, la perte ne déclenche aucun arrêt, et il
garde une vitesse tant que l'ordre de marche est là.

**Réaction attendue : une rampe** (`SLL` sur [Ramp stop]), celle que demande la
[section 7](#7-ce-qui-se-passe-physiquement-à-larrêt) et que suppose le
simulateur. Une **roue libre** peut pourtant être rencontrée au banc : c'est le
réglage d'usine de `SLL`, le logiciel ne relit pas ce réglage, et le dépôt ne
dit pas la valeur de mise en service. Elle déclenche `SLF1` elle aussi et,
capsule vide à 3 tr/min, elle est sans danger à observer : l'essai se fait, et
l'écart avec la section 7 s'écrit dans le tableau de résultats. Ce que la
section 7 exige avant une séance ne change pas.

1. Bras à 3 tr/min. La personne à la console annonce, puis débranche le câble
   de la liaison **du côté de la console** (l'adaptateur USB du Pi), jamais
   dans l'armoire, et lance le chronomètre.
2. Console, après trois échanges ratés d'affilée : carte **Variateur**
   `comm_lost`, barre latérale Securite `go_silent` (règle `comms_lost`). La
   console n'écrit plus rien : c'est voulu, et définitif pour ce processus.
3. Variateur : il garde sa dernière consigne jusqu'à l'expiration de `ttO`,
   puis affiche `SLF1` et applique `SLL`. Noter le délai entre le
   débranchement et `SLF1` (attendu : `ttO`), puis le temps d'arrêt et sa forme
   (rampe attendue ; roue libre si `SLL` est resté au réglage d'usine).
4. **Si `SLF1` ne s'affiche pas, ou si le bras ne ralentit pas dans
   `ttO` + 5 s : la personne au sectionneur coupe l'alimentation du variateur,
   AVANT de rebrancher la liaison et AVANT de relancer la console.** Sans
   défaut déclenché, le variateur peut avoir gardé l'ordre de marche et sa
   consigne : le retour de la liaison, ou le redémarrage de la console,
   pourrait remettre le bras en mouvement. L'essai s'arrête là, non conforme :
   noter ce qui a été vu, et ne pas recommencer avant d'avoir relu `SLL` et
   `ttO` et compris l'écart.
5. `SLF1` affiché et bras à l'arrêt complet : rebrancher le câble. Vérifier
   que **rien ne repart**.
6. Arrêter la console et la relancer (un `go_silent` ne s'acquitte pas),
   recharger la page, refaire l'attestation.
7. Console attendue : carte **Variateur** `fault`, `LFT brut 5`, encadré
   `DEFAUT SLF1 (LFT brut 5) : perte de communication Modbus : ...`, Securite
   `ramp_down` (règle `drive_fault`, verrouillée). Un départ est refusé tant
   que ce verdict tient (`a latched safety verdict stands (drive_fault) ...`).
8. **Reset defaut variateur** : accepté (`SLF1` est réarmable), la pastille du
   variateur quitte `fault` ; acquitter ensuite `drive_fault`. Le bras ne
   bouge pas.

**Essai 2 : sous-tension (`USF`, LFT 22).**

1. Bras à 3 tr/min. Sur l'annonce de la personne à la console, la personne au
   sectionneur ouvre le sectionneur ou le disjoncteur **du variateur seul** :
   le Pi doit rester alimenté pour que la console observe. Si les deux
   partagent la même protection, l'essai devient celui de la coupure secteur
   complète : le noter. Ne rien débrancher à la main, ne pas ouvrir l'armoire :
   le bus continu reste chargé après la coupure.
2. Le variateur n'a plus de puissance : le bras s'arrête en **roue libre**.
   Noter le temps d'arrêt.
3. Regarder la console et noter laquelle des deux branches s'est produite. Les
   deux sont conformes, avec chacune ses critères. Dans les deux, la séance est
   terminée et un verdict reste verrouillé.
   * **Branche A : la console lit le défaut avant que le variateur ne
     s'éteigne.** Critères : carte **Variateur** `fault`, `LFT brut 22`,
     encadré `DEFAUT USF (LFT brut 22) : sous-tension secteur : ...`, Securite
     `ramp_down` (règle `drive_fault`, verrouillée). La liaison tombe ensuite
     avec le variateur : `comm_lost` puis `go_silent` sont alors attendus
     aussi.
   * **Branche B : la liaison tombe d'abord.** La console ne lit aucun code et
     aucun n'est attendu d'elle : le critère « code lu » ne s'applique pas.
     Critères : carte **Variateur** `comm_lost`, Securite `go_silent` (règle
     `comms_lost`), aucun encadré `DEFAUT`. Écrire « non lu » dans la ligne
     `LFT brut` du tableau de résultats. Le code ne peut alors être relevé que
     sur le variateur, à l'étape 4.
4. Attendre l'extinction complète de l'afficheur du variateur, puis remettre
   sous tension. **Rien ne doit repartir.** Noter ce qu'affiche le variateur.
   Deux attentes **à confirmer**, tirées du manuel et jamais observées sur
   cette machine : `USF` s'efface de lui-même au retour de la tension, et le
   dernier défaut mémorisé par le variateur est `USF`. Relever ce dernier
   défaut si le terminal le montre ; sinon écrire « non relevé ».
5. Relancer la console si elle était en `go_silent`, refaire l'attestation,
   noter l'état de la carte **Variateur** (attendu : pas de défaut en cours ;
   `LFT brut` peut afficher `aucun`, la console ne lisant LFT que sous un mot
   d'état en défaut).

**Essai 3 : défaut externe (`EPF1`, LFT 8).** À faire en dernier : c'est le
seul qui demande de modifier la configuration du variateur.

1. Prérequis matériel : une entrée logique libre du variateur, commandée par
   un contact accessible sans ouvrir l'armoire. La câbler est une intervention
   électrique, variateur hors tension, par une personne habilitée, selon le
   manuel d'installation de l'ATV320. Ce dépôt ne dit pas quelles entrées sont
   libres : à relever sur le schéma de l'armoire.
2. Variateur à l'arrêt, au clavier : affecter [Ext Error assign] `ETF` à cette
   entrée, laisser [Ext Error Condition] `LET` sur [Active high], laisser
   [Ext Error Resp] `EPL` sur [Freewheel Stop], le réglage d'usine. Ne pas
   choisir [Ignore], [Configured Stop], [Fallback Speed] ni [Speed
   maintained] : d'après le manuel, ces réponses ne déclenchent pas le défaut
   ou laissent le moteur tourner. Le logiciel n'écrit jamais ces réglages.
3. Bras à 3 tr/min. La personne à la console annonce, puis actionne le
   contact.
4. Variateur : `EPF1`, arrêt en roue libre. Console attendue : carte
   **Variateur** `fault`, `LFT brut 8`, encadré
   `DEFAUT EPF1 (LFT brut 8) : defaut externe signale par une entree logique ou un bit : ...`,
   Securite `ramp_down` (règle `drive_fault`, verrouillée), séance terminée.
5. **Relâcher le contact d'abord, avant tout reset**, et attendre l'arrêt
   complet du bras. Sous [Active high], le manuel dit le défaut déclenché sur
   le front montant de l'entrée et présent tant qu'elle est à 1 ; il dit aussi
   qu'un reset n'efface qu'un défaut dont la cause a disparu. Ne pas demander
   de reset tant que le contact est actionné : ce que le variateur en ferait
   n'est pas établi.
6. Contact relâché, bras à l'arrêt : **Reset defaut variateur**. Deux issues,
   à noter. Accepté : la pastille du variateur quitte `fault`. Refusé par la
   console avec `reset refuse : aucun defaut a acquitter (...)` : le variateur
   avait déjà quitté le défaut, il n'y a rien à réarmer. Dans les deux cas,
   acquitter ensuite `drive_fault`. Le bras ne bouge pas. Si la pastille reste
   `fault` après un reset accepté, ne pas insister : vérifier que le contact
   est bien relâché, et noter.
7. **Remettre `ETF`, `LET` et `EPL` à leurs valeurs relevées avant l'essai**, et
   le noter.

**Critères de réussite, pour chaque essai.** Le bras s'arrête sans que personne
n'ait eu à couper l'alimentation du variateur (hors essai 2, où c'est l'essai) ;
le code lu par la console est celui attendu et le mnémonique affiché par le
variateur est le même (à l'essai 2, branche B, la console ne lit aucun code :
voir les critères de cette branche) ; la séance est terminée et un verdict
reste verrouillé ; rien ne repart quand la cause disparaît (câble rebranché,
tension revenue, contact relâché) ; le message affiché est celui de la table.

**Tableau de résultats (vide : essais non réalisés).**

| | Essai 1, `SLF1` | Essai 2, `USF` | Essai 3, `EPF1` |
|---|---|---|---|
| Date ; personne au sectionneur ; personne à la console | | | |
| Version de la console (pastille Version) | | | |
| Vitesse du bras avant le défaut (imposée : 3 tr/min) | | | |
| Mnémonique affiché par le variateur | | | |
| `LFT brut` lu par la console (attendu : 5, 22, 8 ; « non lu » à l'essai 2, branche B) | | | |
| Essai 2 : branche A ou B | sans objet | | sans objet |
| Encadré `DEFAUT ...` affiché (texte exact) | | | |
| Verdict de Securite (règle, action, verrouillé) | | | |
| Délai entre la cause et le défaut (s) | | | |
| Temps d'arrêt (s), rampe ou roue libre (essai 1 : rampe attendue, roue libre = écart avec la section 7) | | | |
| Essai 2 : dernier défaut mémorisé par le variateur (attente à confirmer : `USF`) | sans objet | | sans objet |
| Le bras est-il reparti seul quand la cause a disparu ? | | | |
| Reset depuis la console : accepté ou refusé, message | | | |
| Nom de l'enregistrement de séance | | | |
| Conforme (oui / non), remarques | | | |

---

## 7. Ce qui se passe physiquement à l'arrêt

Faits de mise en service repris dans le code (`motor/drive.py`,
`training/plan.py`) :

* L'entrée de sécurité **STO du variateur est pontée**. Il n'existe **aucun
  moyen indépendant de supprimer le couple** : l'arrêt commandé par logiciel est
  le seul arrêt. Aucun frein n'est commandé par le logiciel.
* Le bus continu absorbe environ **11 J** sur environ **420 J** stockés dans le
  rotor en rotation (≈ 2,5 %).
* Rampe de décélération mesurée : 3-4 s ; le code retient
  `COMMISSIONED_DECEL_S` = **4 s**, et refuse un profil dont le cooldown est plus
  court.

Conséquences :

| Situation | Ce qui se passe |
|---|---|
| Arrêt demandé plus vite que la rampe du variateur | défaut **ObF** (surtension du bus, LFT 18) : le variateur passe en **roue libre**, le bras ralentit sans contrôle, plus longtemps. Aucun « arrêt rapide » n'existe donc dans le code. |
| `SHUTDOWN` (6) envoyé sur un arbre qui tourne | transition CiA402 8 : l'étage de sortie tombe, **roue libre**. Mesuré sur le modèle du dépôt : arrêt à t = 144,6 s avec 6, contre t = 10,0 s en gardant la commande de marche. D'où l'ordre `SWITCH_ON` (7) puis `SHUTDOWN` (6), et seulement à l'arrêt confirmé par RFRD. |
| QUICK_STOP, E-STOP, arrêt de sortie du processus | LFRD = 0, commande de marche **gardée** : le variateur suit sa rampe dEC. |
| Ouverture matérielle du STO (`sto_open`) | le relais et l'entrée STO coupent déjà le couple indépendamment du Pi : l'arbre ralentit en roue libre. La console met LFRD à 0 dans le tic de détection. À l'arrêt constaté par RFRD, un statut frais `SWITCH_ON_DISABLED` confirme que la sortie est déjà retirée : `_settle` le constate sans envoyer de mot de commande. Le verdict `sto_open / QUICK_STOP` reste verrouillé. Refermer ne réactive rien ; acquittement nommé puis nouveau départ et séquence complète d'activation requis. Le modèle simule ce comportement ; la vérification au banc reste à faire après câblage. |
| STOP opérateur, local ou demandé depuis le site | demande de fin enregistrée ; au tic suivant la consigne commence à descendre vers 0 aux limites de mouvement, sans verdict comme sous FREEZE (verrouillé ou non). Un verdict plus sévère décide à sa place : REDUCE et RAMP_DOWN descendent eux-mêmes, QUICK_STOP met la consigne à 0, GO_SILENT se tait. |
| Cible manuelle remise à 0 | même descente, sous FREEZE aussi ; la séance n'est pas en train de se terminer pendant la descente (mode « MANUEL »). À l'arrivée à 0 : la séance continue si aucun avertissement ne tient, elle se termine sur `session_standstill` si un avertissement tient. |
| Programme arrivé à son retour au calme (phase COOLDOWN) | dès le premier tic de la phase, la consigne descend vers 0 aux limites de mouvement, sans verdict comme sous FREEZE (verrouillé ou non) ; le mode reste « SEANCE ». À l'arrivée à 0, rien n'est verrouillé : la séance suit sa chronologie (RECOVERY, puis fin `programme_complete` à la durée prévue). |
| Verdict RAMP_DOWN | consigne descendue par le logiciel (programme 15 tr/min moteur/s ; manuel aux limites de mouvement). |
| Consigne revenue à 0 en cours de séance sans que personne l'ait demandé (`session_standstill`) | la consigne est déjà à 0 quand le verdict tombe, au tic suivant : rien de plus n'est écrit. La séance se termine comme sur tout RAMP_DOWN : marche gardée tant que l'arbre tourne, puis 7 et 6 à l'arrêt confirmé par RFRD. |
| GO_SILENT, boucle bloquée, processus tué | plus de trame : le **ttO** du variateur expire et le variateur applique sa réaction de perte de communication (SLF). Le simulateur suppose ttO = 3 s et une rampe d'arrêt. **Sur le vrai variateur, ttO et SLL ne sont pas relus** (adresses non vérifiées) : ils doivent être contrôlés au clavier avant chaque séance. Si SLL était réglé sur « roue libre » ou « ignorer », une liaison morte laisserait le moteur commandé ou en roue libre. Sur un Pi installé, systemd relance ensuite une console figée ou morte, au repos ; la console relancée ne suppose rien et arrête un variateur qu'elle trouve en marche ([3.6](#36-sous-systemd--signe-de-vie-redémarrage-hors-service)). Cette relance n'arrête pas le moteur plus tôt : seul le ttO le fait. |
| Sortie normale du processus (`shutdown`) | LFRD = 0 synchrone, puis `close()` qui attend l'arrêt mesuré avant de retirer la marche. Si l'arrêt n'est pas confirmé, la marche reste et le ttO finit l'arrêt. |
| Console sans séance, au repos confirmé ou liaison non acquise | libération du transport sans écriture ; l'absence de séance ne prouve pas l'arrêt physique. |
| Console sans séance, liaison acquise mais état non confirmé | `needs_stop_before_release` impose le passage par `shutdown()` ; un état inconnu n'est pas assimilé à un arbre arrêté. |

**Un arrêt demandé descend toujours, même sous FREEZE
([ANH-175](https://linear.app/anheart/issue/ANH-175/stop-operateur-sans-effet-tant-quun-verdict-freeze-est-en-cours-la)).**
Jusqu'au 7 octobre 2026, la branche FREEZE de `TrainingRuntime._command`
réappliquait la dernière consigne sans rien regarder d'autre : un STOP était
enregistré, l'écran affichait « ARRET », et le bras continuait à la même
vitesse tant que le FREEZE durait. Maintenant :

* **Ce qui compte comme un arrêt demandé** (`_stop_asked`) : une fin de séance
  en cours, quelle qu'en soit l'origine (STOP à la console, arrêt demandé depuis
  le site, limite d'une heure de la séance manuelle, verdict de fin acquitté
  avant l'arrêt du bras), ou une cible manuelle à 0. Dans les deux cas, bras
  encore en mouvement. Depuis
  [ANH-189](https://linear.app/anheart/issue/ANH-189/la-descente-prevue-dun-programme-reste-figee-sous-un-verdict-freeze),
  le programme le demande aussi lui-même : toute phase après laquelle il ne
  demande plus de vitesse (`motion_is_over` : COOLDOWN, RECOVERY, DONE).
* **Ce que fait alors le tic sous FREEZE** (`_stop_under_freeze`) : un pas du
  profileur de mouvement vers 0, comme le fait un arrêt sans verdict. Rien ne
  peut y monter, la loi de commande et la FC ne sont pas consultées. Le dernier
  pas d'un programme (de la vitesse minimale à 0) attend comme d'habitude
  (`_passage_too_soon`).
* **Dès le tic suivant.** Le maintien d'un FREEZE ne laisse pas de base de temps
  au profileur, et un REDUCE de programme en laisse une périmée. La descente
  part donc du tic précédent : un tic de mouvement, jamais la durée du maintien.
* **Un FREEZE qui apparaît pendant une descente déjà commencée ne la fige pas** :
  elle continue aux limites de mouvement, jamais au-dessus des consignes d'une
  descente sans FREEZE au même tic (les mêmes aux instants vérifiés).
* **Sans arrêt demandé et avant COOLDOWN, rien ne change** : le FREEZE tient
  la consigne, une cible manuelle plus basse mais non nulle comprise, et la
  reprise se fait comme avant. REDUCE, RAMP_DOWN, QUICK_STOP et GO_SILENT
  décident toujours en premier.

Le mode « ARRET », la phase COOLDOWN ou l'acceptation d'une demande ne prouvent
toujours pas l'arrêt mesuré de l'arbre. Ils vont maintenant de pair avec une
consigne qui descend ou qui vaut 0, sauf sous GO_SILENT, où plus rien n'est
écrit. L'arrêt se lit sur la vitesse mesurée (RFRD).

**La descente prévue d'un programme est suivie sous FREEZE (ANH-189).** Le
retour au calme d'un programme sur sa propre chronologie (phase COOLDOWN sans
qu'aucune fin n'ait été demandée) n'est plus tenu par un FREEZE. Dès le
premier tic de COOLDOWN, la consigne prend la descente de
`_stop_under_freeze` : les limites de mouvement, rien qui puisse monter, le
dernier pas qui attend comme d'habitude. Un FREEZE pris pendant la montée
descend depuis la vitesse qu'il tenait, sans jamais rejoindre le palier. La
descente continue en RECOVERY si elle dure plus que COOLDOWN.

Cette descente n'est jamais plus rapide que les limites de mouvement, et
jamais en retard sur un retour au calme sans verdict : au même tic, sa
consigne est au plus la sienne. Elle peut être **en avance** sur lui, avec les
limites livrées aussi. Un retour au calme sans verdict (comme un STOP sans
verdict sur un programme) a une borne de plus : il marche vers la demande de la
loi de commande, qui descend sur sa propre rampe, `floor(slew × dt)` tr/min
entiers par tic (2 ou 3 à 5 Hz avec les 15 tr/min/s livrés, contre 2,48 pour
les limites de mouvement), après une avance de `slew` fois l'âge de sa
dernière décision (2 à 77 tr/min relevés sur le banc d'essai logiciel). Tant
que cette avance dure, les deux descentes ont les mêmes consignes, tic pour
tic ; quand elle est épuisée, le retour au calme sans verdict va au rythme de
la loi et arrive après. L'écart dépend de la vitesse de départ. Mesuré sur le
banc d'essai logiciel avec le profil livré, sur 27 positions de l'entrée en
COOLDOWN dans la période de régulation : depuis 193 tr/min moteur, jusqu'à
2,6 s plus tard, à 9 positions ; depuis le plafond du profil (276 tr/min
moteur), jusqu'à 4,4 s plus tard, à 16 positions.

La séance se termine alors comme un programme mené à son terme : aucun
`session_standstill`, aucun `session_overrun`, fin `programme_complete` à la
durée prévue ; un FREEZE verrouillé reste à acquitter avant le départ suivant.
Cela vaut pour un FREEZE verrouillé, et pour un FREEZE non verrouillé dont la
cause cesse avant le RAMP_DOWN verrouillé de sa règle : 60 s pour `hr_stale`,
dont le REDUCE à 30 s, arrivé pendant la descente, ne change pas cette fin, et
120 s pour `attendant_absent`. Si elle dure jusque-là, ce RAMP_DOWN termine la
séance sur son verrou, comme avant. Une séance manuelle n'a pas de phase de ce
genre : un FREEZE y tient la consigne jusqu'à un arrêt demandé. `session_overrun`
reste la seconde barrière derrière cette garde (vérifié en retirant la garde
dans un test). Détails et vérifications dans
[securite.md](securite.md#78-la-descente-prévue-dun-programme-est-suivie-sous-freeze-anh-189).

Les distinctions de libération du transport sont exercées par `tests/test_initial_inspection_cancellation.py`
et `tests/test_acquisition_evidence.py`, notamment le cas acquis mais illisible
`test_cancelled_unreadable_acquired_drive_is_stopped_without_resumption`.

HSP (vitesse haute du variateur) est la limite qui tient quand le logiciel se
trompe. Le code accepte HSP ≤ 50,0 Hz parce que le moteur est **désaccouplé** au
banc ; le code dit explicitement que cette limite **doit être abaissée avant
d'accoupler le bras** (clavier d'abord, puis le code).

---

## 8. La synchronisation avec le tableau de bord

**Santé machine (ANH-148).** `src/health.py` ajoute `health` au heartbeat toutes
les dix secondes. `health_system.py` lit les sources Linux et l'espace libre
du volume des enregistrements; une source absente ou illisible donne `null`.
La collecte et la sauvegarde des compteurs passent par un worker dédié avec
une attente maximale d'une seconde, hors boucle de contrôle et hors pool ECG.
Les compteurs sont mis à jour en mémoire à chaque tic et sauvegardés à chaque
collecte dans `health-counters.json`; une coupure peut perdre les observations
depuis la dernière sauvegarde réussie. Un fichier de compteurs corrompu reste
inconnu. Les enregistrements restent en attente jusqu'à leur dépôt confirmé.

Convex conserve le dernier rapport et un historique minimum/maximum/dernière
valeur par cinq minutes. Le site indique l'ancienneté et les sources inconnues;
voir [la carte de santé du tableau de bord](tableau-de-bord.md)
et [les champs et durées de conservation](convex.md#santé-machine-anh-148).

`src/cloud_sync.py` et `src/record_uplink.py`. Actif seulement si
`MACHINE_API_KEY` est renseignée (et `CONVEX_URL` en `https://…convex.site`,
ou `http://localhost` / `http://127.0.0.1`). Sans clé, la console fonctionne
exactement pareil, sans tableau de bord.

| Sens | Quoi | Route Convex | Cadence |
|---|---|---|---|
| Pi → Convex | battement de cœur avec l'état (mode, phase, FC, vitesses, g, action de sécurité), la version logicielle, la version du contrat et, si la console enregistre, `recordDegraded` : l'enregistrement de séance est incomplet ou ne peut pas être écrit ([15.3](#153-quand-le-disque-refuse-se-remplit-ou-se-tait)) | `POST /api/machine/heartbeat` | toutes les 10 s (seuil hors ligne du tableau de bord : 90 s) |
| Pi → Convex | profils dont les paliers cardiaques égalent ceux du superviseur ; depuis le contrat 1.11, avec ce que la console a fait du catalogue signé : `catalogRevision` (`null` sur les programmes de secours), `accepted`, `rejected` avec la raison de chaque refus ([8.8](#88-le-catalogue-de-programmes-signé-anh-138)) ; depuis le contrat 1.12, `profilesDigest`, l'empreinte de la liste tenue, la même que le `digest` de `GET /api/profiles` | `POST /api/machine/profiles` | quand la révision du magasin change, ce qu'elle dit du catalogue, ou l'empreinte de sa liste |
| Convex → Pi | le catalogue de programmes publié, signé (contrat 1.11, ANH-138) : la console vérifie la signature, revalide chaque programme et garde ceux qu'elle accepte ([8.8](#88-le-catalogue-de-programmes-signé-anh-138)) | `GET /api/machine/programmes?since=<révision>` | au démarrage, puis au plus une fois par minute, **au repos seulement**, par une tâche à elle (`catalog_step`) |
| Pi → Convex | toute séance lancée ici (MANUEL ou AUTO), sous la référence que porte son enregistrement (`local_ref` du manifeste), avec le début tel que la console l'a daté et l'âge de la séance, et son passager (`userId`, plus `subjectLabel` tant que la console a son nom en mémoire ; rien pour le banc) | `POST /api/machine/training/local` | dès que le dossier de son enregistrement existe, par la tâche de veille (8.6), avant tout autre envoi de la séance ; refaite tant qu'elle n'est pas acquittée, après un redémarrage aussi |
| Pi → Convex | confirmation du départ d'une séance lancée à distance : `startedAt` est l'heure murale lue à la demande, `sessionAgeMs` vaut 0 ; pour un lancement automatique, depuis le contrat 1.12, `profilesDigest`, l'empreinte de la liste que la console tient | `POST /api/machine/training/start` | par la tâche CloudSync après le clic opérateur et les contrôles locaux, avant `submit_start` ; après un 2xx, le curseur évite une seconde confirmation |
| Pi → Convex | télémétrie à 1 Hz **relue dans `ticks.csv`** : le premier tic de chaque seconde entière de la séance | `POST /api/machine/training/telemetry` | toutes les 5 s quand la séance est à jour ; un lot de 300 points au plus toutes les 3 s quand elle a du retard |
| Pi → Convex | événements de la séance **relus dans `events.jsonl`**, rangés après filtrage des pings `attendant_ping` et événements `t < 0` | `POST /api/machine/training/events` | avec la télémétrie, 200 au plus par envoi |
| Pi → Convex | fin de séance, avec la raison que porte l'enregistrement | `POST /api/machine/training/end` | quand l'enregistrement est fermé et sa télémétrie acquittée |
| Convex → Pi | le lancement proposé au dernier poll, avec la version du contrat du serveur. AUTO : profil, identifiant de passager, FC max, âge (déduit de l'année de naissance), libellé reçu pour la retenue locale. BANC LESTÉ (contrat 1.9, ANH-250) : masse déclarée, note, lanceur, aucun passager. Le compte des incidents graves ouverts de la machine (`incidents_open_high`, contrat 1.10, ANH-145), que lit le pré-vol | `GET /api/machine/training/poll` | toutes les 3 s au repos, quels que soient les programmes, y compris tant qu'une offre attend une décision et qu'aucune séance ne tourne |
| Convex → Pi | la liste des passagers de la machine : identifiant, nom, FC max, année de naissance ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)), gardée en mémoire seulement | `GET /api/machine/roster` | au démarrage, puis toutes les 60 s au repos, par une tâche à elle |
| Convex → Pi | une demande d'arrêt transmise au chemin STOP ordinaire : la consigne descend aux limites de mouvement, même sous FREEZE (section 7) | `GET /api/machine/training/status` | dès que le tableau de bord tient la séance pour démarrée, puis toutes les 3 s tant qu'elle n'est pas finie, par une **tâche à part** (`cloud_stop_step`) : la question ne passe derrière aucun envoi ([8.6](#86-ce-que-la-synchronisation-ne-peut-pas-coûter)) |

Règles :

* Les pings discrets et les événements de repos à `t < 0` restent dans le
  fichier local et son dépôt complet. Ils ne créent aucune ligne dans le
  flux d'événements du tableau de bord. Le `seq` est le rang après filtrage,
  identique en direct et à la reprise ; ces lignes ne prennent aucun rang et
  ne sont pas comptées comme illisibles. Une ligne illisible garde son rang
  et est signalée. La télémétrie garde le point à `t = 0`, dernier tic de repos
  avant la commande de départ pour la console ; les points négatifs sont omis.

* **Rien d'autre ne descend.** Aucune vitesse ne descend jamais du site. La
  seule séance manuelle qu'un lancement du site peut amener est une séance de
  banc lestée (contrat 1.9, ANH-250, `BenchLaunch`), aucune personne à bord,
  qu'un opérateur confirme à la console en attestant
  `capsule lestee, aucune personne a bord, personne dans le rayon du bras`, puis
  pilote à la console ; une séance avec personne à bord ne peut jamais être
  lancée à distance. Un lancement d'un mode inconnu, ou de banc hors de sa
  forme (occupation, masse hors de 0 à 200 kg, note de plus de 500 caractères),
  est ignoré avec un avertissement, jamais armé. Avec les programmes désactivés
  et des paramètres médicaux signés, un lancement AUTO reçu est laissé comme
  s'il n'était pas là, comme quand une telle console ne demandait rien. La
  liste des passagers ne lance rien : elle dit qui un départ tapé à la console
  peut nommer. Le catalogue signé ne lance rien non plus : il dit quels
  programmes la console accepte de proposer, après les avoir revalidés
  ([8.8](#88-le-catalogue-de-programmes-signé-anh-138)).
* Le poll offre au plus un lancement distant à la fois. Un nouveau résultat
  remplace l'offre précédente; un résultat réussi sans lancement la retire.
  Tant qu'elle est offerte, la page Seance montre le nom obtenu par
  `subject_id` dans le roster tenu à cet instant, le programme, le lanceur et
  un bouton unique de confirmation opérateur. `subjectLabel` reçu du poll ne
  sert qu'à retenir ce libellé en mémoire lors de la formulation d'un refus;
  le nom affiché vient du roster. Le bouton local de démarrage est masqué tant
  que l'offre est affichée. Si le roster tenu ne contient pas le passager, la
  page indique la raison et la confirmation est refusée sans fin due; après
  récupération, un nouveau clic est nécessaire. Ce choix conservateur du côté
  sûr doit être signalé au chef de projet.
* Le bouton de confirmation de la page n'envoie aucun appel réseau lui-même :
  il enregistre l'accord dans CloudSync. La tâche CloudSync revérifie le
  passager dans le roster tenu, applique les contrôles locaux et ceux du
  panneau, puis envoie `training/start`. Seulement après un 2xx elle soumet
  le départ à la boîte de la machine; le Pi rejoue ses contrôles et revérifie
  le passager au moment de l'armement, en gardant l'âge et la FC max du
  lancement. Une absence du roster après le 2xx envoie une fin échouée.
  Sans confirmation, aucun `training/start` ni armement. La
  confirmation est une notification `warning`, préfixée `console:`, avec
  l'alias du confirmateur en `actor` : au repos elle va au journal de bord,
  et l'enregistrement armé
  porte aussi `console: launch_confirmed` avec cet alias, une seule fois,
  et la commande `operator_action` `confirm_remote_launch` sous le même `actor`
  (ANH-85), que le rejeu lit sans rien demander au runtime.
  La commande effective reste écrite une fois sous son kind d'entrée.
  Le nom du passager n'est pas
  écrit dans l'enregistrement ou un journal et n'est pas envoyé dans la
  déclaration de séance distante; il ne sort vers la page que dans la réponse
  JSON de la route locale.
* Après un refus du tableau de bord, la console n'arme pas et n'envoie pas
  `training/end`; ce lancement ne peut plus être confirmé. Une demande sans
  réponse ou un empêchement temporaire garde le lancement récupérable, sans
  armement ni fin : un nouveau clic explicite est possible tant que le poll
  offre encore ce lancement, et aussi, une fois qu'il ne l'offre plus, 60 s au
  plus après le clic de la première confirmation restée sans réponse
  (`LAUNCH_TIMEOUT`, contrat 1.8). Convex tient alors la séance active, son 2xx
  perdu, et répond 200 à la confirmation répétée tant que la machine n'a rien
  envoyé de la séance et que l'arrêt n'a pas été demandé, dans les 90 s qui
  suivent le départ daté par le serveur à la première confirmation. Passé les
  60 s, plus aucune demande n'est envoyée pour ce lancement et il disparaît ;
  jamais pour une autre séance, et il n'est plus confirmable dès que le
  serveur refuse. Un refus local avant la demande ou après le 2xx envoie une
  fin échouée et est définitif. Aucun essai n'est
  automatique. Convex retire l'offre 45 s avant son échéance;
  la console n'ajoute pas de délai de confirmation à une offre que le poll
  propose. Le libellé visible est
  `depart distant refuse (HTTP <n>, <code>)` (ou `depart distant refuse
  (HTTP <n>)` sans code); un 409 `arming_refusals` affiche son message stable.
  Une absence de réponse dit `depart distant non confirme : confirmation
  indisponible`, et une route inconnue dit `route training/start inconnue`.
* Chaque appel renvoie un `Result` ; un réseau mort ne fait que rendre l'image
  du tableau de bord périmée. **Rien de ce qui est dû au tableau de bord
  n'attend en mémoire** : c'est sur le disque, dans les enregistrements de
  séance (8.1).
* Un arrêt venu du tableau de bord est attribué à « tableau de bord ». Il est
  honoré **quelle que soit la version de contrat** du serveur (section 14).
  Il appartient à sa séance : transmis une fois, il ne masque pas l'arrêt
  demandé pour la suivante, et une réponse arrivée après la fin de la séance
  qu'elle concerne n'arrête pas celle qui a commencé entre-temps.
* **Une séance lancée du tableau de bord reste arrêtable depuis le tableau de
  bord, ou ne tourne pas.** Si le tableau de bord répond à la confirmation de
  son départ par autre chose qu'un oui (séance annulée entre-temps, mais aussi
  426, 401, 403, 5xx, route inconnue), la console arrête la séance tout de
  suite, une fois : personne ne pourrait l'arrêter depuis le site. Sans
  réponse exploitable (réseau coupé, délai de 3 s dépassé, ou réponse 2xx qui
  n'est pas un objet JSON), la séance continue sous le seul superviseur local,
  comme toute séance sans tableau de bord, et la confirmation est refaite.
* Un lancement venu d'un serveur d'une autre majeure de contrat, ou qui
  n'annonce pas sa version, n'est **jamais armé** : voir
  [Versions et compatibilité](#14-versions-et-compatibilité).

### 8.1 Ce qui est envoyé vient du disque

Ce que le tableau de bord reçoit d'une séance n'est plus ce que la console
gardait en mémoire pendant qu'elle tournait : c'est ce que dit
l'enregistrement sur le disque ([section 15](#15-lenregistrement-de-séance-boîte-noire-locale)),
relu depuis l'endroit que le tableau de bord a acquitté en dernier. Une
console tuée au milieu d'une séance doit donc au tableau de bord exactement ce
que son disque contient, et le lui envoie après son redémarrage.

**Le curseur.** Un petit fichier par enregistrement,
`<racine>/<nom du dossier>.sync.json`, **à côté** du dossier et non dedans :
le dossier d'un enregistrement ne contient que les fichiers du format
([enregistrement.md](enregistrement.md#arborescence)), et sa relecture
signalerait tout autre fichier. Il contient l'identifiant de la séance côté
tableau de bord (et si son départ lui a été confirmé), l'identifiant du
démarrage du système pendant lequel l'enregistrement a été fait
([8.5](#85-les-dates)), l'endroit acquitté de `ticks.csv` et le `t` du dernier point
acquitté, l'endroit acquitté de `events.jsonl` et le rang du dernier
événement, l'état de la fin (`pending` ou `sent`), l'état de l'ensemble
(`pending` ou `complete`), et trois compteurs (points et événements acquittés
sans être stockés, requêtes refusées pour de bon). Il ne contient aucune
mesure.

| Propriété | Comment |
|---|---|
| Créé dès que la console relie la séance à son enregistrement, dans la seconde qui suit le départ, avant toute réponse du tableau de bord et même quand le lien est retenu | avec son curseur, un enregistrement est repris où le tableau de bord s'était arrêté, et la console peut encore dire l'âge de la séance |
| Lié à son enregistrement | il porte la référence du manifeste (`local_ref`) : un curseur qui en nomme un autre (un fichier copié ou renommé à la main) n'est pas utilisé, même s'il dit `complete`, et l'enregistrement est renvoyé depuis son début |
| Écrit après chaque acquittement | fichier temporaire privé dans le même dossier, `fsync`, puis renommage : un lecteur voit l'ancien curseur ou le nouveau, jamais la moitié d'un |
| Privé | mode 600, donné à l'appel qui crée le fichier : le curseur et la liste `.sync-baseline.json` sont créés par `create_private` (`src/record/writer.py`), comme tout fichier d'un enregistrement ou posé à côté ([15.7](#157-ce-que-lenregistrement-dit-des-personnes-et-sa-protection)). Le curseur est remplacé à chaque acquittement, ce qu'un fichier écrit une fois ne demande pas : il est donc créé sous un nom à lui, `fsync`, puis renommé sur l'ancien |
| Ce n'est pas la vérité, seulement une économie | un curseur **tronqué, illisible, d'une autre version ou qui ne correspond pas à son fichier** fait renvoyer l'enregistrement **depuis son début** ; le tableau de bord ne stocke qu'une fois ce qu'il a déjà (un point est connu par `(séance, t)`, un événement par `(séance, rang)`) |
| Un curseur dont le dossier n'existe plus | retiré par la purge de rétention, puis retenté à la purge suivante si la suppression est refusée. Le nettoyage au démarrage le retire aussi, avec les fichiers temporaires laissés par une console tuée pendant une écriture. Les fichiers temporaires en cours d'écriture ne sont jamais touchés par la purge périodique ([15.5](#155-rétention--rien-nest-purgé-sans-dépôt-confirmé)) |
| Un enregistrement **sans aucun curseur**, déjà là quand la synchronisation a listé le dossier pour la première fois | n'est pas envoyé : il a été fait avant que cette console tourne pour la première fois avec un tableau de bord configuré (version antérieure de ce logiciel, ou pas de clé). Leur liste est écrite une fois à côté des enregistrements (`.sync-baseline.json`, privé, écrit comme un curseur), et la console dit alors combien elle en met de côté (plus bas) |
| Un enregistrement **sans aucun curseur**, apparu depuis | est envoyé, depuis son début, au démarrage suivant de la console : il n'a jamais été lié à son curseur (console tuée dans la première seconde de la séance, disque qui a refusé le curseur, ou séance faite pendant qu'aucune clé n'était posée, [8.4](#84-après-un-redémarrage-de-la-console)). Le journal le dit (`was never tied to a cursor`). Supprimer un curseur à la main fait donc **renvoyer** l'enregistrement |

**La télémétrie à 1 Hz.** `ticks.csv` est écrit à 5 Hz. Le point d'une seconde
de la séance est son **premier tic**. La règle ne dépend que du fichier :
relire depuis le curseur, ou depuis le début, donne les mêmes points aux mêmes
dates, ce qui permet au tableau de bord de reconnaître un point qu'il a déjà.
Un trou dans les tics reste un trou dans les points : rien n'est inventé.

**Seules les lignes complètes sont lues.** Une dernière ligne en cours
d'écriture est laissée à la lecture suivante. Une ligne complète
incompréhensible est passée et comptée dans le journal de la console : elle ne
retient pas ce qui la suit. Un événement illisible garde son rang. Une suite
d'octets sans fin de ligne plus longue qu'une lecture (512 kio : des zéros
laissés par une coupure de courant, par exemple) n'est pas une ligne : elle
est passée elle aussi, sur autant de lectures qu'il faut, comptée une fois, et
ce qui la suit est lu. Le curseur retient qu'il est au milieu d'elle
(`ticks_mid_line`, `events_mid_line`).

**Ce qui n'est pas envoyé.** Les trames du variateur (`drive_frames.jsonl`),
les blocs ECG bruts (`ecg_raw/`) et `sensors.csv` ne sont ni lus ni envoyés :
ils voyageront avec le dépôt des enregistrements complets (ANH-130). Seuls les
événements de séance de son `events.jsonl`, après omission des pings discrets
et des événements à temps négatif, sont envoyés. Le journal
hors séance (`logbook/`, à côté des enregistrements,
[15.9](#159-le-journal-hors-séance)) n'est pas un enregistrement : il n'est ni
listé, ni lu, ni envoyé, et n'a pas de curseur.

**Ce que la console dit quand une séance n'arrivera pas comme prévu.** Dans la
liste d'événements de la page, sous la même forme que
`serveur incompatible (...)`, et dans le journal :

| Phrase | Quand |
|---|---|
| `seance declaree sans son enregistrement : le tableau de bord n'en recevra les mesures que si l'enregistrement apparait` | le dossier de l'enregistrement d'une séance démarrée à la machine n'est pas apparu dans les 10 s qui suivent le départ : elle est déclarée sans lui. S'il apparaît plus tard, il est lié à la séance à ce moment-là et ses mesures partent |
| `enregistrement de la seance en cours introuvable ou illisible : le tableau de bord n'en recoit pas les mesures, et n'en apprendra pas la fin si la console s'arrete avant elle` | 10 s après le départ, l'enregistrement de la séance en cours n'a toujours pas pu être lié à elle : son manifeste ne se lit pas, les lectures du disque ne reviennent pas, ou, pour un lancement du tableau de bord, aucun dossier n'a été ouvert. La séance a été dite au tableau de bord et son arrêt y est demandé comme pour une autre ; rien d'elle n'est envoyé et elle n'a pas de curseur. Dit une fois par séance, jamais avec la phrase précédente. Si le manifeste finit par se lire, l'enregistrement est lié à ce moment-là et ses mesures partent. Ce qui clôt une telle séance côté tableau de bord : [8.7](#87-limites) |
| `curseur de synchronisation non ecrit : si la console redemarre, la suite de cette seance pourrait ne pas arriver au tableau de bord` | le disque refuse le curseur. L'envoi continue ; dit une fois par panne. Après un redémarrage, l'enregistrement est renvoyé depuis son début s'il n'a aucun curseur et que la liste des enregistrements antérieurs existe ; si le disque a refusé cette liste aussi, il ne l'est pas |
| `liste des enregistrements anterieurs a la synchronisation etablie : N enregistrement(s) sans curseur mis de cote, non envoyes au tableau de bord` | la console vient de faire la liste des enregistrements antérieurs (`.sync-baseline.json`), faute d'en trouver une lisible : à son premier démarrage avec un tableau de bord configuré sur ce dossier, ou de nouveau si le fichier a été supprimé ou ne se lit plus. Tout ce qui n'a pas de curseur à ce moment-là y entre et n'est pas envoyé. Quand la liste est refaite, un enregistrement fait depuis et qui attendait d'être envoyé en fait partie et ne le sera pas. Dit au démarrage avec le nombre, **chaque fois** que la liste est faite et qu'elle met au moins un enregistrement de côté, qu'un autre enregistrement porte un curseur ou non |

### 8.2 Dans quel ordre

1. **La séance en cours.** Tant qu'elle a quelque chose de prêt à envoyer,
   rien d'autre n'est envoyé.
2. **La séance qui vient de finir** : le tableau de bord la montre encore en
   cours.
3. **Toutes les autres, de la plus ancienne à la plus récente** (le nom d'un
   dossier d'enregistrement commence par la date de son début) : celles qu'un
   lancement précédent de la console a laissées inachevées, et celles qui ont
   fini dans ce lancement pendant que le lien ne répondait pas.

Pour une séance : la **déclaration** (ou la confirmation du départ) d'abord,
puis la télémétrie, les événements, et la **fin** quand l'enregistrement est
fermé et sa télémétrie acquittée.

Débit : **jamais deux lots de télémétrie à moins de 3 s l'un de l'autre,
quelles que soient les séances, chacun de 300 points au plus**
(`CATCH_UP_PERIOD`). C'est sous la limite que Convex pose sur cette route,
deux lots toutes les 5 s par machine (contrat 1.4, ANH-166) ; 3 s plutôt que
2,5 s parce que l'étape d'envoi revient une fois par seconde. Une séance en
cours qui est à jour envoie toutes les 5 s ce qu'elle a mesuré depuis ; si un
lot de rattrapage vient de partir, elle attend son tour, 3 s au plus. Une
séance en retard n'est pas même relue avant son tour. Ne portent pas de
télémétrie et n'attendent donc pas ce rythme : une déclaration, une fin sans
enregistrement (un lancement refusé), et la fin d'une séance dont tous les
points sont déjà partis.

### 8.3 Ce que chaque réponse fait au curseur

| Réponse | Cas | Effet |
|---|---|---|
| **Acquittée** | 200 | Le curseur avance après tout ce que la requête portait, stocké ou non. Le serveur compte ce qu'il n'a pas stocké parce que daté hors de la séance (`rejected`) : ce nombre est écrit dans le journal de la console (`N points of session ... acknowledged but not stored`) et cumulé dans le curseur (`rejected_points`, `rejected_events`). Ces points sont derrière le curseur : les renvoyer donnerait la même réponse. |
| **Retenue** | pas de réponse (réseau, délai de 3 s), 401, 403, 408, 425, **426**, 429, 5xx | Rien n'a été reçu. **Le curseur ne bouge pas et rien n'est abandonné.** L'étape d'envoi n'envoie plus rien pendant 15 s, puis la même requête est refaite. Le premier contact de la séance en cours (déclaration ou confirmation du départ) et la question de l'arrêt ne sont pas de cette étape et n'attendent pas cette retenue : ils n'attendent que leurs propres échecs ([8.6](#86-ce-que-la-synchronisation-ne-peut-pas-coûter)). Un 429 retient en plus sa route aussi longtemps que le serveur le demande (fin de [8.6](#86-ce-que-la-synchronisation-ne-peut-pas-coûter)). |
| **Route inconnue** | 404 sans code stable | Pour les événements (un Convex antérieur au contrat 1.1) : ils restent dus, et la télémétrie et la fin continuent sans eux. La route est redemandée une fois par minute tant que la séance s'envoie ; une fois sa fin partie, l'enregistrement est mis de côté jusqu'au démarrage suivant de la console, qui redemande. Pour toute autre route : comme « retenue ». |
| **Refusée** | tout autre refus | Avec un code qui dit que la même requête sera toujours refusée (`invalid_request`, `session_not_found`, `session_not_pending`, `machine_not_found`, `payload_too_large`) : passée tout de suite. Sinon (`request_failed`, ou pas de code) : essayée **trois fois en tout**, à 15 s d'intervalle, puis passée. Une requête passée est comptée dans le curseur (`refused`) et écrite dans le journal ; ce qui la suit n'est pas retenu. |

Une déclaration acquittée sans identifiant de séance ne sert à rien : elle est
refaite toutes les 15 s. Ni la séance en cours, ni celle qui vient de finir,
ni le refus d'un lancement ne l'attendent ; les séances plus anciennes rangées
derrière elle, si.

Depuis ANH-144, un poll qui porte un lancement l'offre sur la page Seance au lieu
de l'envoyer à `training/start`. Le roster est recherché par `subject_id` à la
lecture de la page puis à la confirmation; le nom envoyé en `subjectLabel` par
Convex sert uniquement à retenir une éventuelle phrase de refus. Sans passager
dans le roster tenu, la page donne la raison et la confirmation est refusée.
L'opérateur utilise le champ existant et confirme par le bouton unique. Le clic
est une annotation `warning`, préfixée `console:`, avec `actor` égal à l'alias
du confirmateur ; sans enregistrement, il va au `logbook/events.jsonl`. À l'ouverture de
l'enregistrement armé, le même alias est écrit dans un événement
`warning` de détail `console: launch_confirmed`, et dans la commande
`operator_action` `confirm_remote_launch` (ANH-85). La commande effective reste
écrite une fois sous son kind d'entrée. Aucun nom de passager n'est écrit
dans le dossier, le
journal de bord ou les journaux du processus; le nom affiché sort vers la page
uniquement dans la réponse JSON locale.

CloudSync traite ensuite l'accord : pré-vérification locale et contrôle du
roster, puis
`training/start` avec `startedAt` mural et `sessionAgeMs: 0`. Un 2xx seul
autorise `submit_start`, qui rejoue les contrôles; l'armement rejoue les portes
du panneau et revérifie le roster. Le curseur de la séance est marqué confirmé, pour que l'envoi de
séance ne poste pas `training/start` une seconde fois. Sans confirmation, il
n'y a ni demande réseau ni armement. Un refus local avant la demande ou au
moment de l'armement est écrit comme une fin échouée et rend ce lancement
définitif. Un refus du tableau de bord n'envoie pas `training/end` et ne peut
plus être confirmé.

**Le lancement lié à la liste (contrat 1.12).** Un lancement automatique
nomme un programme par son identifiant, et l'écran de confirmation n'en
montre que le nom : la console a pu prendre, au repos, un autre contenu sous
le même identifiant entre le lancement et le poll qui l'apporte (le
catalogue d'un autre déploiement signé par la même clé, une mise à jour de
l'image). Le lancement porte donc l'empreinte de la liste d'où il a été fait
(`profilesDigest` du poll, que Convex a prise de l'envoi des profils), et la
console envoie celle de la liste qu'elle tient avec `training/start`. Convex
refuse un lancement d'une autre liste, 409 `programme_changed`, la séance
échouée avec ce code ; la console, elle, n'arme jamais un lancement
automatique dont l'empreinte n'est pas la sienne, ni un lancement sans
empreinte (fait avant le déploiement de 1.12, ou pour une console qui n'en
envoyait pas), même sur un 2xx : elle l'écrit comme une fin échouée, avec les
mots de `programme_changed`, et il faut le relancer. Un lancement de banc ne
porte aucun programme : sa confirmation ne change pas. Testé par
`tests/test_launch_programme_list.py` (un tableau de bord qui arme tout ce
qu'on lui envoie : la console seule tient le refus). Une absence de réponse ou un empêchement temporaire ne
demande pas de fin; seul un nouveau clic explicite peut refaire une demande :
si le poll propose toujours la séance, ou, une fois qu'il ne la propose plus,
60 s au plus après le clic de la première confirmation restée sans réponse
(contrat 1.8).

Les phrases de refus sont celles réellement produites : un autre refus dit
`depart distant refuse (HTTP <n>, <code>)` (ou sans code), un lien retenu dit
`depart distant non confirme : confirmation indisponible`, et une route inconnue
dit `route training/start inconnue`. Les refus 409 avec un code
`arming_refusals` gardent leur phrase stable. Convex cesse d'offrir le lancement
45 s avant son échéance; la console n'ajoute pas de délai de confirmation à
une offre que le poll propose. Si Convex a pris le départ mais que son 2xx se
perd, la console reste non armée et garde l'offre que le poll ne propose plus.
Une nouvelle confirmation dans les 60 s envoie de nouveau `training/start`, qui
reçoit 200 tant que la machine n'a rien envoyé de la séance et que l'arrêt n'a
pas été demandé, dans les 90 s qui suivent le départ daté par le serveur à la
première confirmation (contrat 1.8, ANH-240) : la console arme une seule fois.
Après un 2xx, la boucle n'arme le lancement que tant que la liaison
l'attend : 60 s au plus après l'étape qui a envoyé la confirmation
(`LAUNCH_TIMEOUT`, compté jusqu'au début de l'armement). Passé ce délai, la
liaison envoie la fin échouée « la boucle n'a ni demarre ni refuse », et une
boucle qui prend la commande plus tard la refuse sur la console avec
`lancement du tableau de bord abandonne : pas arme dans les 60 s qui ont suivi
sa confirmation`, sans redemander `training/start` ni rien envoyer de plus
(`CloudSync.begin_arming`, demandé avant toute autre porte du départ : un lancement
déjà échoué ne l'est pas une seconde fois). Avant, elle armait, redemandait le départ, pouvait
recevoir 200 dans les 90 s du serveur, puis s'arrêtait quelques secondes plus
tard sur la fin échouée.
Sans nouveau clic dans les 60 s,
Convex peut garder la séance active jusqu'à son interruption. Le bouton exige
un opérateur connecté (ANH-152) et c'est lui, la confirmation sur place
d'ANH-85 : sans lui aucun lancement distant ne fait tourner le moteur, ni en
attendant, ni à l'expiration du lancement (`PENDING_SESSION_TTL_S` de Convex,
séance `failed` avec `expired_before_start`), ni après un redémarrage de la
console (`tests/test_remote_launch_on_site.py`, sur la console réelle et le
variateur simulé).

Le chemin ci-dessus ne change pas celui d'une séance déjà armée dont le départ
n'avait pas été confirmé (compatibilité avec les anciennes consoles). Dans
`RecordUplink._confirm`, un refus ou une route inconnue arrête aussitôt cette
séance ; une panne réseau sans réponse laisse la confirmation due. Une réponse
qui arrive après la fin de la séance qu'elle concerne n'arrête pas celle qui a
été armée entre-temps. `watch_stop` continue aussi d'arrêter sur
`stopRequested` ou `active: false`. Une **déclaration** refusée pour de bon
clôt l'enregistrement sans rien en envoyer : sans séance côté tableau de bord,
rien ne peut être reçu.

### 8.4 Après un redémarrage de la console

À sa première étape où la séance en cours ne lui prend pas la place, le lien
liste une fois, du plus ancien au plus récent, les enregistrements dont le
curseur ne dit pas `complete` et ceux, apparus depuis sa toute première
liste, qui n'ont pas de curseur ; il retire les curseurs orphelins. Chacun
est repris où le tableau de bord s'était arrêté :

- **déjà déclaré** : le curseur porte l'identifiant de la séance, rien n'est
  redéclaré ;
- **jamais déclaré** (le réseau manquait depuis le départ) : il est déclaré
  avec ce que dit son manifeste. L'enregistrement ne contient aucun nom : la
  séance apparaît avec l'alias de l'opérateur (`op-…`) et sans nom de
  programme ;
- **jamais lié à son curseur** (console tuée dans la première seconde, disque
  qui refusait le curseur) : il est envoyé depuis son début ; le tableau de
  bord ne stocke qu'une fois ce qu'il aurait déjà ;
- **jamais fermé** (la console a été tuée pendant la séance) : il se termine
  par `interrupted`, séance échouée, datée de son dernier tic. Si la fin du
  fichier ne contient aucun tic lisible (64 kio ou plus sans fin de ligne
  après la coupure), elle est datée du dernier point que l'enregistrement a
  donné, le premier tic de sa dernière seconde : moins d'une seconde plus tôt.
  La queue du fichier n'est lue qu'une fois, sur 64 kio : la console ne
  remonte pas plus loin chercher le tic exact ;
- **fermé** : il se termine par la raison de son manifeste
  (`operator_stop: <texte de l'arrêt>`, `shutdown`, …), comme si la console
  n'avait pas redémarré.

Une sortie ordinaire de la console (SIGTERM) en cours de séance ferme
l'enregistrement avec `shutdown`, après l'arrêt du variateur ; la fin part au
démarrage suivant.

**Ce qui est envoyé, et depuis quand.** La limite est le premier démarrage de
cette console avec un tableau de bord configuré (`MACHINE_API_KEY`) sur ce
dossier d'enregistrements : c'est à ce moment-là que la liste des
enregistrements antérieurs est écrite, et que la console dit combien elle en
met de côté ([8.1](#81-ce-qui-est-envoyé-vient-du-disque)).

| Enregistrement | Envoyé au tableau de bord |
|---|---|
| fait avant ce premier démarrage | **non**, jamais |
| fait depuis, tableau de bord configuré | oui, pendant la séance, et au démarrage suivant pour ce qui restait |
| fait depuis, **sans** tableau de bord configuré (clé retirée entre-temps) | **oui**, au premier démarrage où une clé est de nouveau configurée : il n'a pas de curseur et n'est pas sur la liste. La séance apparaît alors sur le tableau de bord de la machine que désigne cette clé, sous l'alias de l'opérateur |

**Aucun réglage ne permet de garder locaux les enregistrements de la
troisième ligne**, et il n'y en aura pas : c'est la décision du chef de
projet du 14 octobre 2026 (ANH-216). Une séance faite pendant qu'aucune clé
n'était posée part donc au tableau de bord dès qu'une clé l'est de nouveau,
sans que la console le demande : sa télémétrie, ses événements et sa fin,
puis, une fois sa fin acquittée, l'enregistrement entier s'il porte
l'inventaire `files` (dépôt dans Convex Storage,
[enregistrement.md](enregistrement.md#dépôt-vérifié-dans-convex)). Le seul levier est manuel, **console
arrêtée** et avant de la relancer avec une clé : supprimer
`.sync-baseline.json`. La liste est alors refaite de tout ce qui n'a pas de
curseur, ces enregistrements y entrent et ne seront jamais envoyés, et la
console dit combien elle en a mis de côté, qu'un autre enregistrement porte
un curseur ou non. Le levier ne trie pas : un enregistrement fait avec une
clé mais jamais lié à son curseur (console tuée dans la première seconde,
disque qui refusait le curseur) entre aussi dans la liste et n'est plus
envoyé non plus.

### 8.5 Les dates

La console n'a pas d'horloge sauvegardée : démarrée sans réseau, elle date ce
qu'elle écrit d'une heure fausse, corrigée d'un coup au retour du réseau. Elle
sait maintenant le dire : le manifeste de chaque enregistrement porte
`clocks.wall_trusted`, faux quand aucun service de temps ne tenait l'horloge à
son ouverture ([12.4](#124-lhorloge-murale-et-le-journal-de-la-console)). Ce
drapeau reste sur le disque : il n'est pas envoyé au tableau de bord, et ce qui
suit ne change pas.

- **Dans l'enregistrement**, un tic et un événement sont datés en secondes
  depuis le début de la séance, sur l'**horloge monotone**. Le manifeste porte
  l'heure murale du début (`clocks.utc_start`) et la lecture monotone du même
  instant.
- **Dans une requête**, le `t` d'un point ou d'un événement est ce début plus
  le temps écoulé : **une seule lecture de l'heure murale, au départ**, puis
  des durées. La fin est datée de même. Une correction de l'heure murale en
  cours de séance ne déplace donc aucun point, et aucun n'est refusé pour
  elle.
- **L'âge de la séance** (`sessionAgeMs`) accompagne les déclarations du
  dossier et les mesures : le temps écoulé sur l'horloge monotone. Pour le
  `training/start` pré-armement, il vaut intentionnellement 0 et `startedAt`
  est l'heure murale lue à l'instant de la demande. Le tableau de bord date
  ainsi le départ à la confirmation. Convex n'applique cet âge qu'avec une date
  de début (`startedAt`) : sans elle, il garde la date du lancement
  (`startFromAge`, `convex/training.ts`). Chaque point et événement est d'abord daté
  depuis ce début par le temps monotone écoulé, puis Convex les décale tous du
  même écart sur son axe serveur ([convex.md, Deux horloges](convex.md#deux-horloges)).
  Une console datée de 1970 ne fait apparaître aucune séance en 1970.

Après un redémarrage **de la console seule** (le système n'a pas redémarré),
l'horloge monotone est la même : l'âge reste exact. Le curseur retient pour
cela l'identifiant du démarrage du système (`boot_id`, lu dans
`/proc/sys/kernel/random/boot_id`).

Après un redémarrage **du système**, plus rien ne relie les deux horloges :

| L'enregistrement est daté | Ce que la console dit | Ce que le tableau de bord affiche |
|---|---|---|
| après le 1er janvier 2024 | aucun âge | la date que la console avait écrite, comme avant. Elle peut être fausse de la durée pendant laquelle le Pi était éteint ; le tableau de bord n'a aucun moyen de le savoir. Sur le Pi, le manifeste de l'enregistrement le dit (`clocks.wall_trusted`, [12.4](#124-lhorloge-murale-et-le-journal-de-la-console)) |
| avant (une horloge jamais réglée) | un âge **minimal** : le temps depuis lequel cette console tourne, plus la durée de l'enregistrement, plus une minute | la séance, datée au plus tard qu'elle puisse avoir commencé. Sa vraie date est perdue ; elle n'est ni en 1970, ni lue comme mesurée à l'instant |

### 8.6 Ce que la synchronisation ne peut pas coûter

- **Jamais dans le tic.** `RecordUplink.step` tourne dans une tâche à lui
  (`records_step`, ANH-239), qui n'appelle aucune fonction du tic et que le tic
  n'appelle pas. Le battement de cœur, les programmes et l'interrogation des
  lancements ont la leur (`cloud_step`) : ils n'attendent plus l'envoi.
- **Aucune lecture sur la boucle.** Chaque lecture d'enregistrement et chaque
  écriture de curseur se fait sur un fil `record-io` **réservé à la
  synchronisation**, distinct des fils de l'export et de ceux du traitement
  ECG : une à la fois, bornée en taille (512 kio de `ticks.csv`, 300 points,
  200 événements) et en durée (2 s, 10 s pour la liste du démarrage). La
  mémoire tenue est celle d'un lot.
- **Un disque qui ne répond pas** retient l'envoi et rien d'autre : l'étape
  suivante trouve le fil occupé et rend la main tout de suite, sans rien
  empiler. Une séance démarrée à la machine dont l'enregistrement n'apparaît
  pas en 10 s est déclarée quand même, sans enregistrement, et la console le
  dit (8.1) : le tableau de bord apprend son départ et sa fin, et ses mesures
  seulement si l'enregistrement finit par apparaître.
- **L'arrêt demandé du tableau de bord n'attend derrière aucune lecture ni
  aucun envoi de séance.** Une tâche à elle, `cloud_stop_step`, regarde toutes
  les 50 ms ce qu'elle a à faire, et ne lit rien sur le disque :
  1. **dire la séance au tableau de bord** : confirmer le départ d'un
     lancement dès que la séance est armée, ou déclarer une séance démarrée à
     la machine dès que le dossier de son enregistrement existe, sous la
     référence que porte le nom de ce dossier (`RecordUplink.greet`). C'est la
     première chose que le tableau de bord apprend d'une séance, et ce qui
     permet de lui demander si un arrêt est voulu ;
  2. **poser la question de l'arrêt** (`GET training/status`) : une première
     fois dès que le tableau de bord tient la séance pour démarrée, puis
     toutes les 3 s.

  L'étape d'envoi (`records_step`) peut attendre une lecture, une écriture de
  curseur, un envoi ou tout un rattrapage : rien de cela ne retarde ni l'un ni
  l'autre. Mesuré en temps simulé, séance armée au milieu d'un rattrapage,
  temps comptés depuis l'armement (confirmation ou déclaration envoyée /
  première question) : 0,05 / 0,10 s lien et disque sains ; 0,05 / 0,10 s
  avec un rattrapage et des lectures à 1,8 s ; 0,05 / 2,55 s si chaque requête
  prend en plus 2,5 s (la question attend la réponse à la confirmation, rien
  d'autre). Ensuite, intervalle entre deux questions (médiane / maximum) :
  3,00 / 3,05 s dans ces trois cas, pendant que l'étape d'envoi dure jusqu'à
  7,4 s dans le deuxième et 14,7 s dans le troisième.

  **Une retenue de l'étape d'envoi ne les retarde pas non plus.** Une requête
  de cette étape restée sans réponse exploitable (un lot de télémétrie, des
  événements, une fin, de la séance en cours ou d'une séance rattrapée) arrête
  l'étape d'envoi pendant 15 s
  ([8.3](#83-ce-que-chaque-réponse-fait-au-curseur)). Le premier contact et la
  question ne lisent pas cette retenue : ils n'attendent que **leurs propres
  échecs**. Mesuré de même, 100 minutes à rattraper, chaque lot de télémétrie
  recevant un 503 ou restant sans réponse (3 s) pendant que les autres routes
  répondent, séance armée à sept instants, de 0,3 à 14,3 s après le départ du
  premier lot : 0,05 / 0,10 s à chaque fois, pour un lancement comme pour une
  séance démarrée à la machine, puis une question toutes les 3,00 s.

  Aucune réponse faite à une autre requête n'est héritée, pas même celles qui
  parlent de tout le lien (401 ou 403 : clé refusée ; 426 : contrat refusé).
  Le premier contact coûte une requête, et sa réponse décide ce que celle
  d'un lot ne décide pas : une confirmation que le serveur ne prend pas fait
  arrêter la séance tout de suite
  ([8.3](#83-ce-que-chaque-réponse-fait-au-curseur)), alors qu'attendre la fin
  d'une retenue héritée laisserait tourner jusqu'à 15 s une séance que le
  tableau de bord ne tient pas pour démarrée et que personne ne peut y
  arrêter. Une déclaration reçoit, elle, la même réponse que le lot, puis
  attend pour son propre compte.

  Ce qui reste devant la première question, et rien d'autre :

  - le regard de la tâche : 50 ms au plus avant chaque chose ;
  - pour une séance démarrée à la machine, la création du dossier de son
    enregistrement par le fil du journal (10 s au plus : au-delà elle est
    déclarée sans) ;
  - la réponse du tableau de bord à la confirmation ou à la déclaration (une
    requête, 3 s au plus) ;
  - l'échec de ce premier contact lui-même. Resté sans réponse exploitable ou
    retenu par le serveur (réseau, délai, 401, 403, 408, 425, 426, 429, 5xx,
    route inconnue), il est refait 15 s plus tard, et pas avant ; de même une
    déclaration acquittée sans identifiant de séance, ou refusée sans code
    définitif. Tant qu'il n'a pas abouti, l'étape d'envoi n'envoie rien
    d'aucune séance ;
  - une question d'arrêt sur la séance précédente encore en vol quand la
    suivante est armée : la tâche de veille fait une chose à la fois, et le
    premier contact de la nouvelle séance attend le retour de cette question,
    3 s au plus. C'était déjà le cas avant cette tâche à part.

  Une requête de l'étape d'envoi encore en vol quand une séance est armée
  n'en fait pas partie : si sa réponse est une retenue, elle retient l'étape
  d'envoi pendant 15 s, et le premier contact de la séance armée part quand
  même au regard suivant de la veille.

  Tant que le tableau de bord ne tient pas la séance pour démarrée, sa réponse
  à la question se lirait comme une demande d'arrêt : elle n'est donc pas
  posée avant, ni pour un lancement dont le serveur n'a pas pris le départ (la
  séance est alors déjà arrêtée). La question elle-même n'a pas d'attente
  d'échec : restée sans réponse, elle est reposée 3 s plus tard.
- **La liste des passagers ne retient rien.** Une tâche à elle,
  `roster_step`, la demande ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)),
  une demande à la fois, jamais pendant une séance : l'étape d'envoi ne
  l'attend plus. Mesuré en temps simulé (`tests/test_roster_task.py`), au repos
  pendant 130 s, une liste qui met 45 s à venir, ou retenue jusqu'à 100 s :
  battement de cœur à 0, 10, 20... 130 s, interrogation des lancements à 0, 3,
  6... 129 s, la liste demandée à 0, 60 et 120 s (à 0 et 100 s quand elle est
  retenue). Séance démarrée à la machine à 30 s pendant que la liste est
  attendue : déclarée à 30,05 s, première question d'arrêt à 30,05 s, puis
  toutes les 3,00 à 3,05 s. Demandée par l'étape d'envoi, comme avant, la même
  liste de 45 s faisait partir le premier battement de cœur et la première
  interrogation à 45 s, et les battements suivants à 55, 105 et 115 s. À la
  sortie, cette tâche est annulée avec les autres avant l'arrêt du variateur :
  une demande restée sans réponse ne retarde ni la sortie ni cet arrêt.
- **L'envoi des séances ne retient rien d'autre.** Une tâche à lui,
  `records_step`, l'avance d'une étape par seconde, puis les retours des
  passagers, qui attendent que la fin de leur séance soit arrivée. Mesuré en
  temps simulé (`tests/test_records_task.py`), au repos pendant 130 s, une
  séance laissée sur le disque à rattraper et sa déclaration qui met 45 s à
  recevoir sa réponse : battement de cœur à 0, 10, 20... 130 s, interrogation
  des lancements à 0, 3, 6... 129 s. Envoyé depuis l'étape du lien, comme
  avant, le même envoi faisait partir le deuxième battement de cœur et la
  deuxième interrogation à 45 s.
- **La sortie n'attend pas.** À la sortie de la console, les tâches du lien,
  celle de l'envoi comprise, sont annulées avant l'arrêt du variateur ; une étape qui attendait le disque ou le
  réseau rend la main à l'instant, et le fil de lecture, démon, ne retient pas
  le processus. L'ordre de sortie reste : variateur arrêté d'abord.

**Quand le tableau de bord demande d'attendre (contrat 1.4, ANH-166).**
Convex limite le débit de huit routes par machine : heartbeat, interrogation
des lancements, télémétrie, événements, réservation d'un fichier de dépôt,
déclaration d'une séance locale, programmes et commit d'un fichier de dépôt
(les limites sont dans `contracts/machine-api.json`, `rate_limits`, et
expliquées dans [convex.md](convex.md#limitation-de-débit-et-taille-des-corps-anh-166)).
Au-delà, il répond 429 `rate_limited` avec `retryAfterMs`, le délai avant
lequel la même requête serait encore refusée.

- **La console n'y arrive pas d'elle-même.** Ses cadences sont sous ces
  limites, et `tests/test_cloud_rate_limit.py` les y épingle : heartbeat
  toutes les 10 s pour une limite d'un toutes les 5 s, interrogation toutes
  les 3 s pour une toutes les 2 s, télémétrie toutes les 3 s au plus vite pour
  deux lots toutes les 5 s, événements une fois par étape (1 s) pour dix par
  seconde, 64 réservations et commits par étape du dépôt pour une réserve de
  64 chacun et dix par seconde, au plus un commit par réservation ; programmes à
  chaque révision, reprise après échec pas avant 15 s pour une limite d'un
  envoi toutes les 10 s et une réserve de 5 ; une déclaration par séance
  locale, dont le rattrapage se fait une séance à la fois, pour une limite
  d'une par minute et une réserve de 20. Les
  tailles aussi : 300 points et 200 événements par lot, un heartbeat de moins
  de 16 Kio, chacun sous la taille de sa route.
- **Si elle y arrive quand même** (un rattrapage de dépôt sur un lien rapide,
  un serveur réglé plus bas), `PacedTransport` (`src/cloud_sync.py`) retient
  la route : jusqu'à la fin de l'attente demandée, aucune requête de cette
  route ne part, qui que ce soit qui la demande (heartbeat, interrogation,
  envoi des séances, dépôt) ; elle reçoit sur place le même refus 429, sans
  réseau. L'attente est celle de `retryAfterMs`, bornée à 5 min
  (`MAX_RATE_WAIT`) ; 15 s quand le serveur n'en dit pas (`RATE_WAIT_UNSAID`).
  Chaque retenue est écrite une fois dans le journal, au début, avec la route
  et sa durée (`dashboard: /api/machine/heartbeat refused for its rate (HTTP
  429, rate_limited): not asked again for 4.2 s`). Les autres routes ne sont
  pas retenues.
- **Rien n'est perdu.** Un 429 est une réponse retenue (8.3) : le curseur ne
  bouge pas, la même requête est refaite après l'attente ; pour le dépôt, le
  fichier reste sur le disque et la purge locale attend toujours sa
  vérification. La pastille **Serveur** ne passe pas `en erreur` pendant
  chaque attente : une retenue, sur place ou par le serveur, ne change pas
  l'état tant que les routes qui portent le heartbeat et la séance ont dit
  quelque chose de reconnaissable dans les 25 dernières secondes. Elle reste
  `joignable` si une autre route prend ce qui est envoyé dans ce délai. Elle
  ne passe `en erreur` qu'après **25 s sans rien d'accepté sur ces routes**,
  avec le motif de la dernière retenue si celle-ci reste le dernier échec.
  Les réponses à la question d'arrêt ne remettent pas ce délai à zéro
  ([section 14](#14-versions-et-compatibilité)).
- **La question de l'arrêt n'est jamais retenue**, et Convex ne la limite pas.
- Un corps trop grand reçoit 413 `payload_too_large` : la même requête serait
  toujours refusée, elle est passée (8.3). La console n'en envoie pas : ses
  lots sont sous ces tailles.

### 8.7 Limites

- Une séance n'est **close** côté tableau de bord qu'une fois son
  enregistrement fermé par le fil du journal. Si le disque ne le ferme jamais,
  la fin part quand même, 10 s après que le runtime a fini la séance, avec la
  raison du runtime.
- Derrière un défaut variateur verrouillé, l'enregistrement est fermé quand la
  phase atteint `DONE` ([15.1](#151-où-et-quand)) : la séance est close côté
  tableau de bord à ce moment-là, alors que le runtime attend encore le
  réarmement. Le battement de cœur continue de la nommer : la machine reste
  « en séance » pour le site tant que le runtime n'a pas fini. La console ne
  demande plus au tableau de bord si un arrêt est voulu : il tient la séance
  pour finie, et sa réponse se lirait comme une demande d'arrêt.
- Une étape d'envoi enchaîne quelques lectures et quelques requêtes, chacune
  bornée (2 s par lecture, 10 s pour la liste du démarrage, 3 s par requête).
  Sur un disque ou un réseau lents sans être morts, elle peut donc durer
  plusieurs secondes. Mesuré en temps simulé, 100 minutes à rattraper : 7,5 s
  avec chaque requête à 2,5 s ; avec en plus des lectures à 1,8 s, 14,7 s
  pour une séance armée en plein rattrapage (le cas de 8.6) et 18,3 s pour une
  séance armée au démarrage même de la console. Seul l'envoi attend
  d'autant : le battement de cœur, les programmes et le poll ont leur tâche
  (`cloud_step`) depuis ANH-239, et la déclaration ou la confirmation de la
  séance en cours et la demande d'arrêt du tableau de bord la leur (8.6). Le
  registre des séances perdues, écrit par l'étape du lien avant qu'elle
  attende le réseau, attend son tour derrière une lecture de l'envoi en cours
  plutôt que d'être refusé pour elle : le temps de cette lecture, 10 s au plus
  pendant la liste des enregistrements faite au démarrage (`SCAN_TIMEOUT`),
  2 s sinon (`READ_TIMEOUT`), puis 2 s au plus pour sa propre écriture. Le tic, l'arrêt à la console et
  le superviseur n'en dépendent pas non plus.
- Une séance en cours dont l'enregistrement ne peut pas être lié à elle
  (manifeste qui ne se lit pas, lectures du disque qui ne reviennent pas,
  aucun dossier pour un lancement du tableau de bord) est quand même dite au
  tableau de bord et suivie pour l'arrêt. Rien d'elle n'est envoyé, elle n'a
  pas de curseur, et la console le dit 10 s après le départ (8.1). Sa fin
  part de la mémoire de la console, avec la raison du runtime, quand la séance
  finit. **Si la console s'arrête avant** (coupure, processus tué, sortie
  ordinaire), le tableau de bord n'en reçoit pas la fin : la séance y reste
  active, sans mesures, jusqu'à ce que le serveur la marque **« interrompue,
  fin inconnue »**, faute de nouvelles d'elle pendant 10 min (plus bas).
  Aucune fonction du serveur ne termine une séance active sans la fin
  envoyée par la console : cette marque n'est pas une fin, un arrêt demandé
  sur le site n'est qu'une demande faite à la machine, et le passage hors
  ligne d'une machine (90 s) ne touche pas à ses séances. La console
  n'envoie cette fin à un démarrage suivant que si l'enregistrement se lit
  de nouveau : sans curseur et absent de la liste des enregistrements
  antérieurs, il est alors envoyé depuis son début, puis clos
  ([8.4](#84-après-un-redémarrage-de-la-console)). Tant qu'il ne se lit pas,
  il est laissé à chaque démarrage, et le journal le dit
  (`cannot be read (...): left until the next start`).
- **Une séance dont le serveur n'a plus de nouvelles** (ANH-216). Une séance
  active dont le serveur n'a rien appris pendant **10 min** passe
  `interrupted`, « interrompue, fin inconnue » sur le site, quand trois
  conditions tiennent ensemble. Aucun battement de cœur de sa machine ne l'a
  nommée comme la séance en cours dans ces 10 min. Son point de plus grand
  `t` et son événement de plus grand rang ont été reçus il y a plus de
  10 min, ou jamais : un point ou un événement renvoyé et déjà stocké ne
  compte pas, ni un point d'un `t` plus petit, ou un événement d'un rang
  plus petit, que le plus grand déjà reçu. Sa première déclaration (séance
  démarrée à la machine) ou la confirmation de son départ (`startedAt` d'un
  lancement du site : l'arrivée de la confirmation moins l'âge que la console
  donne de la séance, jamais avant le lancement ; l'âge n'est lu que si la
  console envoie aussi sa date de début, ce que fait celle de ce dépôt) date
  de plus de 10 min ; une
  déclaration refaite ne compte pas. Toutes ces dates sont celles du serveur : la date de
  début que la machine a écrite n'est pas lue. C'est la tâche de Convex qui
  passe toutes les minutes
  ([convex.md, Tâche planifiée](convex.md#7-tâche-planifiée)). Sont concernées
  une console tuée ou une machine jamais rallumée, une séance dont
  l'enregistrement ne se lit pas et dont la console a redémarré (la machine
  répond de nouveau, mais ne la nomme plus), et aussi une séance qui tourne
  encore sur une machine dont le lien est coupé depuis 10 min. C'est
  pourquoi la marque ne la clôt pas : la console n'en sait rien et n'a rien
  à faire. La question de l'arrêt reçoit toujours `active: true` pour une
  telle séance, elle n'est donc jamais arrêtée par cette marque ; un arrêt
  demandé sur le site lui parvient si elle tourne encore quand le lien
  revient ; le premier battement de cœur qui la nomme la rend de nouveau
  active ; et sa fin, envoyée même des heures plus tard, la clôt avec la
  raison et la date de l'enregistrement. Ses points et ses événements
  envoyés entre-temps sont stockés. Une console dont le contrat n'est plus
  servi voit ses battements de cœur refusés (426) : sa séance en cours passe
  interrompue au bout de 10 min, et la question de l'arrêt, qui répond sous
  tous les contrats, continue de lui dire `active: true`. Ce comportement
  est celui du Convex de ce dépôt, en production depuis le redéploiement du
  29 octobre 2026 (ANH-82).
- Une séance déclarée sans son enregistrement, dont l'enregistrement
  n'apparaît qu'après la fin de la séance, est envoyée au démarrage suivant
  sous la référence de son manifeste : le tableau de bord en garde alors deux
  séances, l'une sans mesures.
- Une console qui n'enregistre pas (construite sans journal, ce qui n'arrive
  que dans les tests) déclare et termine ses séances, sans télémétrie.
- Face à un Convex antérieur au contrat 1.1 : les événements restent dus, un
  lot renvoyé peut être stocké deux fois, et la séance est datée par la
  console ([deploiement.md](deploiement.md#36-ce-que-demande-la-synchronisation-par-relecture-du-journal)).
- Aucune fin n'est abandonnée pour une autre. Celle d'un lancement refusé
  passe en tête, et une séance qui arrive attend derrière. Une fin de séance
  pas encore liée à son enregistrement, déplacée par une autre fin, attend
  derrière elle en mémoire (ANH-144), et retient comme une fin pas encore
  reçue. Une telle fin qui a pu être un arrêt (ou de fin inconnue), déplacée
  ou non, est aussi écrite au registre (`.sync-lost-stops.json`, membre
  `pending`, sous le nom de l'exécution de la console qui l'attend, `run`)
  dès que le pas du lien voit sa fin, avant tout échange avec le tableau de
  bord (battement de cœur, programmes, poll, qui peuvent attendre chacun 3 s)
  et avant que sa fin parte. Le démarrage suivant la lit comme une séance
  perdue (`fin perdue au redemarrage`), à acquitter. Une console arrêtée entre
  la fin et ce pas du lien (une seconde environ) ne l'a pas écrite, et rien ne
  la retient après le redémarrage ; de même si le registre ne s'écrit pas
  (disque plein ou en panne, dit une fois au journal du système) : la ligne
  n'est alors qu'en mémoire. Elle en sort quand le
  tableau de bord a sa fin, quand il la refuse pour de bon (perte `fin
  refusee`) ou refuse pour de bon la déclaration de la séance (perte
  `declaration refusee`), ou quand la séance est liée à son enregistrement,
  que le démarrage suivant liste.
- Retour à une image antérieure, deux cas. Une image qui a déjà le registre
  d'ANH-145 sans ces suites (`330bbbd` par exemple) refuse un registre qui
  porte `released`, `pending` ou `run` (membres inconnus) et le lit comme
  illisible : elle retient une personne à bord (`registre des seances perdues
  illisible`) jusqu'à l'acquittement nommé de l'opérateur, page Pré-vol. Le
  côté sûr, mais un acquittement à prévoir. Une image d'avant ANH-145, comme
  l'image 1.9 du banc `d222a0d`, ne lit jamais `.sync-lost-stops.json` :
  **revenir à `d222a0d` supprime toute retenue pour une séance perdue**,
  aucune n'est plus retenue après le retour arrière.
- L'annonce, au démarrage, de ce qu'un acquittement d'avant a levé
  (`lost_stops_released_before_start`) passe par la file du journal : un fil
  du journal mort ou une file pleine la perd du journal de bord, et seul le
  journal du système la garde. Le registre est vidé de ces levées après
  l'annonce, qu'elle ait atteint le journal de bord ou non.

Vérifié par les tests automatiques, en simulation et en temps simulé
(`tests/test_record_cursor.py`, `test_record_upload.py`,
`test_record_uplink.py`, `test_cloud_journal_wiring.py`, et le test
d'acceptation `test_cloud_journal_e2e.py`, dont les requêtes sont rejouées
contre les vraies fonctions Convex par `convex/journalTrace.test.ts`). Non
vérifié : aucun déploiement Convex réel n'a été contacté, aucune carte SD
n'a été mesurée, et le test « tue » la console en l'abandonnant en mémoire,
pas par un vrai SIGKILL (celui de l'enregistrement est dans
`test_record_abrupt_stop.py`). Le champ `recordDegraded` est envoyé au premier
niveau du corps du battement de cœur, hors de `live` ; le côté Convex ne le
lit pas encore et ne l'affiche nulle part.

### 8.8 Le catalogue de programmes signé (ANH-138)

`src/programme_catalog.py`, contrat 1.11 (entrée `programme_catalog` de
[`contracts/machine-api.json`](../contracts/machine-api.json), côté Convex :
[convex.md](convex.md#le-catalogue-signé-contrat-111-anh-138)). Les programmes
que l'équipe Anheart publie sur le site arrivent sur la machine sans
intervention, mais la console reste l'autorité : elle revalide chacun avec
ses propres règles et refuse, un par un, ce qui ne passe pas.

1. **Au repos seulement** (`LocalPanel.catalog_at_rest`) : runtime `idle`
   ou `finished`, aucun départ dans la boîte aux lettres, aucun lancement du
   tableau de bord offert, en confirmation ou pas encore armé
   (`CloudSync.launch_in_hand`). Une retenue du pré-vol (incident grave
   ouvert, séance perdue à acquitter, ANH-145) n'en fait pas partie : elle
   ne fait rien tourner, et ce qu'elle ferme, le départ avec une personne à
   bord, se juge de nouveau à chaque départ. Au démarrage, puis au plus une fois par
   minute (`CATALOG_PERIOD`), par une tâche à elle, `catalog_step`, avec la
   même clôture que les autres tâches du lien : une exception y est
   journalisée et ne touche ni la console ni ses programmes. La première
   demande d'un démarrage est toujours la liste entière (`since` absent) :
   elle est jugée avec les règles de ce démarrage. Les suivantes portent
   `since=<révision tenue>`.
2. **La signature avant toute lecture** (`signed_text`) : `payload` est un
   texte, dont les octets UTF-8 exacts doivent porter la signature Ed25519 de
   la clé Anheart, vérifiée avec `config/anheart_catalog.pub` (embarquée
   dans l'image, distincte de `medical.pub`) par la même fonction que le
   fichier médical. Une signature absente, illisible ou qui ne se vérifie
   pas, une clé publique illisible, un texte mal formé : la réponse est
   écartée, la console l'écrit une fois, en `warning`, dans son journal de
   bord (`logbook/events.jsonl` sous les enregistrements) et dans son
   journal, et **ses programmes restent ceux d'avant**. La même réponse
   refusée n'est pas réécrite à chaque minute.
3. **Chaque programme revalidé** (`review`), dans cet ordre :
   `medical_parameters_version` égale à la version signée de la console
   (paramètres non signés : aucun programme accepté) ; tous les contrôles de
   `parse_profile` (`plan.py`), avec les bornes du fichier médical de la
   console, et les mêmes mots que le site ; paliers `hard_max_bpm` et
   `critical_bpm` égaux à `HR_HARD_MAX_BPM` et `HR_CRITICAL_BPM` du fichier
   signé ; `min_run_rpm` au moins la plus petite consigne des limites de
   mouvement signées (`min_run_motor_rpm`) ; `max_rpm` au plus la plaque
   moteur (1380 tr/min), même avec `allow_above_nameplate` ; un plafond
   personne à bord disponible (sinon sa raison, par exemple
   `OCCUPANCY_OCCUPIED_ENABLED=false`), et `max_rpm` sous ce plafond. Un
   identifiant présent deux fois est refusé deux fois. Chaque refus garde sa
   raison, 500 caractères au plus, et l'identifiant 64, comptés en points de
   code Unicode comme Convex les compte.

   **Une console sans personne à bord refuse tout le catalogue.** Avec
   `OCCUPANCY_OCCUPIED_ENABLED=false` (le réglage par défaut) ou des
   paramètres médicaux non signés, il n'y a pas de plafond personne à bord :
   chaque programme est refusé avec cette raison, et le magasin n'en garde
   aucun. Un programme a toujours quelqu'un à bord (porte 4 de
   [4.4](#44-séance-programmée-auto)) : il ne pourrait pas partir. Une séance
   de banc lancée du site part toujours, elle : son départ ne lit pas le
   magasin. Convex ne connaît ni les paliers, ni le plafond, ni le fichier
   médical de chaque console : ce qu'une machine refuse n'apparaît que sur
   sa fiche, « refusé par la machine : » suivi de la raison.
4. **Les acceptés remplacent le magasin**, en une écriture atomique (fichier
   temporaire, `fsync`, puis renommage ; `ProfileStore.replace_catalog` par
   `ProfileWriter`, hors de la boucle), avec la révision du catalogue et la
   version médicale de la console. Les nouveaux programmes ne prennent effet
   que si la console est **encore au repos quand l'écriture a abouti** (voir
   plus bas). Une écriture refusée par le disque laisse l'ancien fichier
   entier et les programmes d'avant, et se dit dans le journal de bord ; le
   catalogue est redemandé en entier à la période suivante. Un catalogue
   identique à ce que le magasin tient n'est pas réécrit. Un catalogue dont
   tout a été retiré vide le magasin : la machine n'a plus de programme. Un
   catalogue où rien n'a jamais été publié (révision 0) n'en est pas un : la
   console garde ses programmes de secours. Si elle tenait un catalogue
   signé, il venait d'un autre déploiement signé par la même clé (la console
   a été rattachée ailleurs) : elle **revient aux programmes de secours**,
   l'écrit sans tampon de catalogue et l'annonce `catalogRevision: null`. Le
   journal de bord le dit dès la décision, avant l'écriture
   (`catalogue 5 retire : ce tableau de bord n'en publie aucun, retour aux
   programmes de secours`) : un redémarrage entre les deux ne perd pas la
   ligne, et une écriture refusée se dit à la suite. Au redémarrage, le
   magasin sans tampon reste tel quel. Si le fichier des programmes de
   secours est illisible, rien n'est écrit : la console n'a plus de
   programme, en mémoire seulement, et le dit une fois ; le disque garde le
   catalogue, jugé de nouveau au démarrage suivant, qu'une image réparée
   ramène aux programmes de secours. Un magasin sans tampon (jamais de
   catalogue) n'est pas touché.
5. **Le tableau de bord le sait** par `POST /api/machine/profiles`
   (`catalogRevision`, `accepted`, `rejected`), renvoyé dès que cela change,
   avec l'empreinte de la liste (contrat 1.12) : un lancement fait d'une autre
   liste n'est jamais armé ([8.3](#83-ce-que-chaque-réponse-fait-au-curseur)).

**Jamais pendant une séance ni sous un lancement.** Rien n'est demandé hors
du repos. Ce qui revient d'une demande faite au repos n'est appliqué que si
la console y est toujours, vérifié deux fois : à l'arrivée de la réponse,
puis quand l'écriture du fichier a abouti, juste avant que les programmes en
mémoire changent (`ProfileWriter`, `may_adopt`). Une séance armée, ou un
lancement du tableau de bord offert ou confirmé pendant la demande ou
pendant l'écriture laisse donc les programmes en mémoire tels qu'il les a
vus. Si l'écriture avait déjà abouti, le disque tient le nouveau catalogue
et la mémoire l'ancien : la console redemande la liste entière au repos
suivant, et ne la met en vigueur qu'à ce moment-là ; redémarrée entre-temps,
elle lit le disque et le juge de nouveau (paragraphe suivant) avant d'en
proposer quoi que ce soit, puis redemande la liste entière. Une séance court
sur sa copie figée (`Program`) : un programme retiré du catalogue ne part
qu'à la prochaine mise à jour, au repos, et ne l'interrompt jamais. Un
lancement dont la boucle n'a dit ni le départ ni le refus en 60 s
(`LAUNCH_TIMEOUT`) ne retient plus le catalogue.

**Au démarrage, avec ou sans tableau de bord.** Juste après la lecture du
magasin (`screen_stored`, appelé par `build_panel`, que la console ait une
clé machine ou non), un catalogue enregistré est jugé par les règles de ce
démarrage. Accepté sous d'autres paramètres médicaux (une nouvelle image, un
nouveau fichier signé) : écarté entier. Sinon, chaque programme que la
machine refuse maintenant (un `MOTOR_MAX_RPM` plus bas, un autre rayon,
`OCCUPANCY_OCCUPIED_ENABLED` passé à `false`) est écarté. En mémoire
seulement, jusqu'au prochain catalogue accepté : chaque programme écarté est
dit dans le journal de bord et au tableau de bord comme refusé, avec sa
raison, et n'est ni proposé ni dit accepté. Un magasin sans catalogue (les
programmes de secours) n'est pas touché.

**Une réponse trop grande.** Une réponse au-delà de ce que la console lit
(1 Mio) est refusée et écrite une fois dans le journal de bord ; les
programmes restent ceux d'avant. Convex refuse de publier un programme qui
ferait dépasser au texte signé 500 000 octets, bien en dessous.

**La page de la console.** La liste des programmes du choix de séance est
redemandée toutes les 10 s : un catalogue accepté y paraît
sans recharger la page. Le programme choisi, et son aperçu, restent tant
qu'il est offert tel quel. Retiré, aucun autre n'est choisi à sa place ;
modifié sous le même identifiant, son aperçu ne vaut plus. Dans les deux cas
la page le dit sous les boutons et **Démarrer** attend l'aperçu de ce que
l'opérateur choisit alors : la page n'envoie jamais un programme que
l'opérateur n'a ni choisi ni vu. `GET /api/profiles` porte `digest`, l'empreinte (SHA-256) du contenu entier de ses
programmes, et la page la renvoie avec **Démarrer** (`profiles_digest`). La
console refuse un démarrage dont l'empreinte n'est plus celle de sa liste
(409, code `profiles_changed`, rien n'est démarré) : un même identifiant peut
désigner un autre contenu après un redémarrage (une mise à jour de l'image
qui change un programme de secours, un autre déploiement signé par la même
clé), et la page n'a pas encore redemandé la liste. Sur ce refus, la page
dit la phrase de la console, ne garde aucun programme choisi, redemande la
liste, et **Démarrer** attend un programme choisi et son aperçu. Un
démarrage sans empreinte est refusé (422) : la page et la console sont
livrées ensemble. L'empreinte est vérifiée sans attente avant la remise du
démarrage, et le catalogue ne change rien tant qu'un démarrage attend dans la
boîte aux lettres : le programme qui part est celui que l'opérateur a vu.

**Sans catalogue.** Un serveur qui ne signe rien (`not_configured`, l'état
de tous les déploiements tant que la clé n'est pas posée), un serveur
antérieur au contrat 1.11 (404), pas de réponse : rien n'est reçu, rien ne
change, rien n'est écrit dans le journal de bord. La clé publique d'ANH-138
n'avait pas de partie privée ; depuis le 21 novembre 2026, celle du dépôt est la
partie publique de la clé posée sur le développement et la production
([secrets.md](secrets.md#34-clés-de-signature)).

**Limite : le rejeu.** Comme pour le fichier médical, la console ne refuse
pas une révision plus ancienne que celle qu'elle tient : un texte signé un
jour par la clé reste acceptable, revalidé par les mêmes règles. Il faudrait,
pour le rejouer, se placer entre la console et Convex malgré TLS ; il ne
pourrait que remettre des programmes publiés un jour, un catalogue vide ou
les programmes de secours (une révision 0 signée).
Refuser les révisions anciennes bloquerait en revanche une console après la
remise à zéro d'un déploiement : le choix est laissé ouvert.

Testé par `tests/test_programme_catalog.py` (horloge manuelle, clés créées
pendant le test ; l'écriture retenue pendant que la tâche du lien offre un
lancement ; le démarrage avec et sans tableau de bord),
`tests/test_profile_persistence.py` (écriture hors de la boucle, entière,
sous un moteur qui tourne), `tests/test_plan.py`, `tests/test_web_api.py`
(l'empreinte refusée après un redémarrage sous des programmes de secours
changés) et `tests/web/panel_profiles.test.mjs` (la page). Non
vérifié : aucun programme publié n'a encore été signé par un déploiement réel
(le 21 novembre 2026, le développement a signé une liste des opérateurs,
acceptée par une console reliée, sans programme publié), et le délai
de deux minutes entre une publication et un programme lançable sur le site
(au plus une minute pour la demande, puis l'envoi des profils) n'a pas été
mesuré contre le déploiement de développement.

---

### 8.9 La liste des opérateurs signée (ANH-152)

`src/console_access.py` (la liste, la connexion, les sessions, le
verrouillage) et `src/operator_sync.py` (le lien), contrat 1.13 (entrée
`operator_list` de [`contracts/machine-api.json`](../contracts/machine-api.json) ;
côté Convex : [convex.md](convex.md#la-liste-des-opérateurs-signée-contrat-113-anh-152)).
La console ne connaît ses opérateurs et ses tablettes que par cette liste,
signée par Convex avec la clé du catalogue, et décide seule avec elle, hors
ligne compris.

1. **Au repos seulement**, comme le catalogue (`catalog_at_rest`), au
   démarrage puis au plus une fois par minute, par une tâche à elle
   (`operators_step`), clôturée comme les autres : une exception y est
   journalisée et laisse la liste en vigueur.
2. **La signature avant toute lecture**, avec la clé publique du catalogue
   (`config/anheart_catalog.pub`) ; puis le texte doit dire
   `kind: "operator_list"` (un catalogue signé par la même clé n'est jamais lu
   comme une liste), être entier et bien formé (un seul opérateur ou appareil
   mal formé et toute la liste est refusée), d'au plus 200 000 octets, chaque
   code haché avec les paramètres du contrat et aucun autre (`n` 32768, `r` 8,
   `p` 1, sel de 16 octets, empreinte de 32 : des paramètres choisis par la
   liste tiendraient la connexion des heures), de cette machine si
   `RECORD_MACHINE_ID` est posé, et plus récente (`issuedAt`) que la liste
   tenue : une liste plus ancienne, ou du même instant mais différente, est
   refusée, pour qu'une réponse ancienne rejouée ne réactive pas un opérateur
   désactivé. Une liste qui ne change personne, ni code ni tablette, est
   écrite aussi pour sa date, au plus une fois par heure (une liste qui change
   quelqu'un l'est aussitôt) : le fichier est toujours la liste en vigueur, à
   sa date près d'une heure au plus, ou une plus récente qu'une séance a tenue
   à l'écart, que le démarrage suivant prend. Un refus est écrit au journal de bord, une fois par raison et
   par signature, et la console garde sa liste.
3. **En vigueur.** Une liste acceptée qui change quelque chose est écrite
   telle que reçue, signature comprise, dans `data/operators.json` (à côté de
   `profiles.local.json`, fichier privé, remplacé d'un coup), puis mise en
   vigueur : une session dont l'opérateur ou la tablette n'y est plus, ou dont
   l'opérateur y a un autre code, prend fin, et le journal de bord le dit. Le
   WebSocket d'une tablette qui n'y est plus est fermé avant son image
   suivante. Une séance commencée pendant l'écriture garde la liste en
   vigueur : la nouvelle est prise au repos suivant (ou au démarrage, depuis
   le fichier). Au démarrage suivant, ce fichier est vérifié
   de nouveau (signature et forme) avant de servir ; refusé (autre clé
   publique dans une nouvelle image, fichier altéré), la console n'ouvre
   aucune action jusqu'à la liste suivante et le dit au journal de bord.
4. **Fermée par défaut.** Une console qui n'a jamais accepté de liste
   n'ouvre aucune action : seuls STOP, E-STOP et les lectures répondent, avec
   un jeton d'appareil. Hors ligne, la dernière liste acceptée vaut tant
   qu'aucune autre n'arrive, sans limite de durée : un opérateur désactivé
   sur le site entre-temps peut encore s'y connecter jusqu'à la
   synchronisation suivante.

**La connexion.** Un opérateur de la liste et son code, vérifié hors ligne
contre le haché scrypt de la liste (`hashlib.scrypt`, sur un fil à part :
quelques dizaines à quelques centaines de millisecondes sur un Pi), une
connexion à la fois. Trois comptes de codes faux, chacun verrouillant
15 min : cinq de suite pour un opérateur (effacé par son bon code), dix
depuis un même appareil quel que soit l'opérateur, vingt sur toute la
console (ces deux derniers effacés après 15 min sans code faux). Les comptes
sont écrits dans `data/operator_lockout.json`, effacements compris ; ce qui
est trouvé verrouillé au démarrage l'est 15 min à compter de ce démarrage
(l'horloge murale du Pi n'est pas sûre après un redémarrage : le compte est
gardé, pas l'heure). La session est liée à l'appareil qui s'est
connecté (cookie `anheart_operator`, `HttpOnly`, `SameSite=Strict`, `Secure`
sur une console qui sert TLS), dure 8 h au plus et 30 min sans action
(la présence de l'accompagnant n'est pas une action), se ferme par
« Se deconnecter », et n'existe qu'en mémoire : un redémarrage ferme toutes
les connexions. Le journal de bord note chaque connexion, déconnexion,
expiration, code faux et verrouillage, sous l'identifiant de l'opérateur ou
`device:<id>`, jamais un code ni un haché ni un jeton.

**Les appareils.** Une requête porte un jeton d'appareil (`X-Anheart-Token`,
`?token=` du WebSocket) : `DEVICE_TOKEN` du `.env`, l'appareil `local`, que
la liste ne peut pas révoquer (la tablette du banc, le navigateur du Pi) ; ou
le jeton d'une tablette de la liste, créé sur la fiche de la machine du site
et révocable. Sans jeton configuré, sur la boucle locale seulement, tout
appelant est l'appareil `loopback`. Un E-STOP ou un STOP fait sans connexion
est attribué à l'appareil : `device:local`, `device:loopback` ou
`device:<id de la tablette>`.

**Amorçage d'une console neuve.** Dans cet ordre, avant de mettre une image
qui porte ANH-152 sur une machine en service :

1. Sur le déploiement Convex, la clé privée du catalogue posée
   (`ANHEART_CATALOG_SIGNING_KEY`), et sa clé publique dans l'image
   ([secrets.md, 3.4](secrets.md#34-clés-de-signature)). Sans elles aucune
   console n'accepte de liste, et toutes n'ouvrent plus que STOP, E-STOP et
   les lectures. Depuis le 21 novembre 2026, la clé est posée sur le
   développement et la production, et sa partie publique est celle du dépôt.
2. Sur la fiche de la machine du site, un admin active au moins un opérateur
   (carte « Accès à la console ») ; chaque opérateur choisit son code, page
   « Mes machines ». Pour une tablette autre que celle du `.env`, l'admin
   crée son jeton et le tape une fois sur la tablette (page Configuration,
   carte « Acces »).
3. La console, reliée au tableau de bord (`MACHINE_API_KEY`, `CONVEX_URL`),
   reçoit la liste à son premier passage au repos, dans la minute qui suit son
   démarrage : la barre latérale passe de `aucune liste d'operateurs recue` à
   `aucun operateur connecte`. Le journal de bord dit
   `liste des operateurs recue : N operateur(s), M tablette(s)`.
4. Hors ligne au banc, une console qui a déjà reçu sa liste la garde. Une
   console qui ne l'a jamais reçue n'ouvre que STOP, E-STOP et les lectures :
   il faut la relier au réseau une fois. Il n'y a pas d'amorçage à la main.
   Avec `RECORD_MACHINE_ID` posé à l'identifiant de la machine sur le tableau
   de bord (celui de l'adresse de sa fiche), la console ne prend que la liste
   de cette machine (`machineId`), au démarrage comme à la synchronisation, et
   dit au journal de bord la liste d'une autre qu'elle refuse. Sans lui,
   `machineId` n'est pas jugé : un `data/operators.json` copié d'une autre
   console du même déploiement serait accepté ; écrire sur le disque du Pi
   donne de toute façon bien plus (MEN-04). Une console dont
   `RECORD_MACHINE_ID` porte autre chose que cet identifiant ne prend aucune
   liste et n'ouvre que STOP, E-STOP et les lectures.

**Migration d'une console déployée.** `UI_TOKEN` est l'ancien nom de
`DEVICE_TOKEN` : il est lu tel quel quand `DEVICE_TOKEN` est absent, et la
console le dit au démarrage. La tablette qui utilisait le jeton partagé
continue donc de lire la page et d'arrêter la machine, sans rien changer.
Les deux à la fois avec deux valeurs différentes : la console refuse de
démarrer (`DEVICE_TOKEN/UI_TOKEN`). Renommer la clé dans
`/etc/anheart/anheart.env` au prochain passage.

Testé par `tests/test_console_access.py` (la liste, la signature, la
connexion, le verrouillage redémarrage compris, les sessions, avec des clés
et des codes créés pendant le test), `tests/test_operator_sync.py` (au repos,
liste ancienne refusée, disque qui refuse), `tests/test_web_access.py`
(chaque route qui agit refusée sans connexion, l'E-STOP et le STOP sans
connexion, l'E-STOP pendant une connexion en cours de calcul, le cookie,
`/healthz`, le WebSocket), `tests/test_access_console.py` (la console entière
en simulation : rien d'ouvert avant la liste, un opérateur désactivé
déconnecté à la synchronisation suivante, redémarrage) et
`tests/web/panel_manual.test.mjs` (la page). Non vérifié : aucun déploiement
Convex réel n'a signé de liste, aucune tablette ne s'est connectée, et le
temps d'une vérification scrypt aux paramètres du contrat n'a pas été mesuré
sur un Pi.

## 9. Les capteurs BITalino

Choisis par `SENSORS` (défaut : `ECG` seul). La console acquiert à 1000 Hz
(`ECG_SAMPLE_RATE`, fixe). A1-A4 arrivent sur 10 bits, A5-A6 sur 6 bits.

**Aucune de ces mesures ne commande le moteur.** La FC de régulation vient de
`signal_processing.py` via `ecg_pipeline.py`. Seul le processeur ECG typé sert
de **veto** : il peut rendre une FC inutilisable, jamais en fournir une. Un
indicateur n'est publié que si la qualité est `GOOD` ; sinon un tiret.
Qualités possibles (`SignalQuality`) : `no_signal`, `mains_dominated`, `noisy`,
`good`.

| Voie | Canal | Fenêtre | Mesures | Limites honnêtes |
|---|---|---|---|---|
| ECG | A1, 10 bits | 10 s | FC (affichage), intervalle RR moyen, RMSSD, battements | Détecteur Pan-Tompkins indépendant de BioSPPy. Veto : doit juger `GOOD` et être à 5 bpm près de la FC de régulation. |
| EDA | A2, 10 bits | 20 s | niveau tonique SCL (µS), fréquence des réponses SCR, amplitude moyenne, nombre | Pleine échelle 25 µS. Électrode décollée, artefact de mouvement (> 10 µS/s) détectés. |
| SpO2 (voie « SPO2 ») | A3, 10 bits | 10 s | fréquence du pouls, indice de perfusion **relatif**, irrégularité du pouls (CV) | **La SpO2 n'est pas mesurable** : une seule longueur d'onde, pas de rapport rouge/infrarouge. Le champ `spo2` vaut toujours `None`, avec la raison affichée. L'indice de perfusion n'est pas comparable à un moniteur clinique. |
| RESP | A4, 10 bits | 30 s | fréquence respiratoire (4-60 /min), amplitude (% d'échelle), régularité, plus longue pause | Pas d'étalonnage absolu (dépend du serrage de la ceinture). Une apnée est **montrée**, pas traitée par la sécurité. |
| EMG | A5, **6 bits** | 5 s | amplitude efficace, activation (%), fréquence médiane, crête | Pas de quantification de 0,051 mV : un muscle relâché est sous un pas de quantification et peut se lire « pas de signal ». |
| LUX | A6, **6 bits** | 60 s | niveau (%), variation, **rotation estimée par scintillement** (tr/min de sortie), changements brusques | Suppose une seule source lumineuse fixe ; en pourcentage de l'échelle, pas en lux. Sert de contrôle croisé indépendant de la vitesse. |

---

## 10. La caméra (présence)

`src/presence/`, activé par `PRESENCE_SOURCE` : `none` (défaut, pas de
caméra), `sim_empty` (caméra **simulée**, capsule vide), `sim_occupied`
(caméra simulée, passager attaché). **Il n'existe pas de vraie caméra** : le
module qui lirait un détecteur réel (`src/presence/detector_link.py`) n'est pas
écrit. Une caméra simulée ne regarde jamais la vraie machine.

La caméra est lue à 20 Hz. Deux régimes :

**Mouvement possible** (en rotation, armé, ou état inconnu) : verdicts
**verrouillés**.

| Id | Condition | Délai | Action |
|---|---|---|---|
| `presence_intrusion` | personne dans la zone, confiance ≥ 0,50 (maintenue jusqu'à 0,30) | 0,10 s ; aucun si confiance ≥ 0,80 ou distance ≤ 0,5 m | QUICK_STOP |
| `presence_bench_occupied` | séance banc, capsule vue occupée | 0,2 s | QUICK_STOP |
| `presence_camera_lost` | pas d'image saine récente depuis > 0,5 s, ou détecteur en échec | aucun au-delà | RAMP_DOWN |
| `presence_zone_uncertain` | détection persistante à confiance ≥ 0,30 | 1,0 s | RAMP_DOWN |
| `presence_rider_absent` | séance occupée, capsule vue vide | 1,0 s | RAMP_DOWN |
| `presence_capsule_unknown` | séance occupée, capsule inconnue | 3,0 s | RAMP_DOWN |
| `presence_rider_unbuckled` | séance occupée, harnais vu défait | 0,5 s | RAMP_DOWN |
| `presence_limb_outside` | séance occupée, un membre hors de la capsule | 0,3 s | RAMP_DOWN |

**Au repos** : rien ne se verrouille ; les mêmes règles deviennent une **porte
de départ** qui refuse (`presence_latched` si un verdict caméra n'est pas
acquitté, `presence_zone_not_clear` si la zone n'a pas été vue dégagée pendant
2,0 s, etc.). Avec une caméra, l'acquittement de la console efface aussi le
verrou de présence (`PresenceAcknowledger`).

Limite connue (écrite dans `src/presence/README.md`) : l'intrusion passe par
`request_estop`, donc elle est enregistrée comme `operator_estop` et
l'acquittement demande « champignon relâché » alors que personne ne l'a touché.

---

## 11. L'âge minimum du passager

* `min_rider_age` du fichier médical signé (**18** dans le fichier livré,
  bornes 10..100 vérifiées au démarrage) : âge minimum d'un passager à bord,
  pour une séance **programmée** et, depuis le 15 octobre 2026 (décision du
  responsable produit), pour une séance **manuelle avec personne à bord**
  (`occupied`). Un âge **inconnu est un refus**.
* L'âge vient de l'année de naissance réglée sur le site par un gestionnaire :
  par la liste des passagers pour un départ tapé à la console
  ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)), par le lancement
  pour un départ venu du tableau de bord. Il ne se saisit plus à la console
  (ANH-84) : un `subject_age` envoyé à `/api/session/start` est refusé (422).
* Messages : « demarrage refuse : annee de naissance du passager non renseignee
  sur le site (a regler par un gestionnaire) » (départ à la console, programmé
  ou manuel avec personne à bord) ;
  « demarrage refuse : age du passager requis pour une seance programmee »
  (lancement distant sans âge) ; « demarrage refuse : passager de N ans,
  minimum M ans (min_rider_age des parametres medicaux) ».
* Abaisser ce seuil est une décision médicale : elle se signe dans
  `config/medical_parameters.json` ([12.6](#126-les-paramètres-médicaux-signés-anh-139)),
  jamais dans un `.env` (la clé `MIN_RIDER_AGE` n'est plus lue et empêche la
  console de démarrer) ni depuis le tableau de bord.
* Ne s'applique pas aux séances de banc : personne n'est à bord, et elles ne
  nomment aucun passager.

---

## 12. La configuration (`.env`)

### 12.1 Clés lues par la console (`src/local_config.py`)

Booléens acceptés : `1/true/yes/on` et `0/false/no/off`. Une valeur vide vaut
« non renseignée ». Toutes les erreurs sont listées d'un coup, puis la console
sort avec le code 2.

Une console qui a appliqué une révision du tableau de bord (ANH-141) prend
les clés de [`contracts/machine-config.json`](../contracts/machine-config.json)
dans `data/config.applied.json` et ignore celles du `.env`
([12.7](#127-la-configuration-tenue-par-le-tableau-de-bord-anh-141)) ; sans
ce fichier, tout vient du `.env`, comme ci-dessous.

| Clé | Défaut | Rôle | Contrainte |
|---|---|---|---|
| `MOTOR_BACKEND` | **aucun (obligatoire)** | `sim` (variateur simulé) ou `serial` (ATV320 réel) | autre valeur refusée |
| `STO_SOURCE` | `sim_ready` si `sim`, `none` si `serial` (le banc réel ne peut donc pas armer avant le câblage, voir [2.2](#22-le-variateur-srcmotor)) | source du retour STO : `none`, `sim_ready`, `sim_open`, `drive_input`, ou `bridged_declared` (pont STO déclaré, aucune lecture, séances manuelles de banc seulement, [2.2](#banc-déclaré-ponté--bridged_declared-anh-92)) | `sim_*` refusé avec `serial`, `bridged_declared` refusé avec `sim` ; valeur inconnue refusée |
| `STO_DRIVE_INPUT` | aucun | entrée du retour du relais de sécurité, actif haut | `LI1` à `LI6`, obligatoire pour `drive_input`, refusée avec toute autre source |
| `MOTOR_PORT` | `ftdi://schneider:rs485/1` | port du variateur : périphérique série (`/dev/ttyUSB0`, `COM3`, `/dev/cu.usbserial-…`) ou URL pyftdi | lu seulement si `serial` ; non vide |
| `MOTOR_SLAVE_ID` | `248` | adresse Modbus (248 = adresse point à point Schneider, mesurée au banc) | 1..247 ou 248 ; 0 (diffusion) refusé |
| `MODBUS_BAUDRATE` | `19200` | débit | entier |
| `MODBUS_PARITY` | `E` | parité | `N`, `E` ou `O` |
| `MODBUS_TIMEOUT_S` | `0.1` | délai de lecture par échange | nombre fini > 0 |
| `MOTOR_REG_OFFSET` | `0` | décalage de la carte de registres (0 mesuré correct au banc) | entier |
| `MOTOR_MAX_RPM` | `300` | plafond moteur en banc (≈ 6 tr/min de sortie) | 0..1380 (plaque) |
| `ECG_SOURCE` | **aucun (obligatoire)** | `sim`, `serial` (`/dev/rfcomm0`, `COM4`, MAC) ou `rfcomm` (macOS) | autre valeur refusée |
| `BITALINO_ADDRESS` | aucun | adresse du BITalino | `rfcomm` : `rfcomm:XX-XX-XX-XX-XX-XX` ; `serial` : port ou MAC, pas `rfcomm:` ; ignoré pour `sim` |
| `BITALINO_MIN_BATTERY_PCT` | `30` | batterie du BITalino en dessous de laquelle le pré-vol refuse un départ avec une personne à bord, et avertit au banc ([4.2](#le-pré-vol-anh-142)) | nombre de 0 à 100 |
| `ARM_RADIUS_M` | **aucun (obligatoire, sans défaut)** | rayon mesuré de l'axe à l'occupant ; tout g affiché en dépend | ]0, 5] m |
| `LEG_TIP_RADIUS_M` | aucun | point du passager le plus éloigné ; la limite de dérivée de g y est jugée | [`ARM_RADIUS_M`, 5] m ; vide = jugée à `ARM_RADIUS_M` (sous-estime la charge aux pieds ; la CAO borne à 2,43 m) |
| `GEAR_RATIO` | `49.79` | rapport du réducteur (confirmé au banc) | > 0 |
| `COAST_TAU_S` | `40` | constante de temps de la roue libre de l'arbre : après une coupure de l'étage de puissance sur un arbre lu tournant, départ et reset de défaut attendent `COAST_TAU_S` × ln(v) ([securite.md, section 2](securite.md#2-ce-que-le-logiciel-garantit)) ; 40 s est prudent, à mesurer au banc ([9.6](securite.md#96-essai-au-banc--procédure-non-faite)) | [5, 300] s ; clé de sûreté de la configuration de la machine |
| `UI_HOST` | `127.0.0.1` | adresse d'écoute de la page | hors boucle locale : `DEVICE_TOKEN` **et** le certificat (`UI_TLS_CERT`, `UI_TLS_KEY`) obligatoires ([12.5](#125-la-page-en-tls-hors-de-la-boucle-locale)) |
| `UI_PORT` | **`8080`** | port de la page | ≠ 8123 (port de `scripts/bench_console.py`) ; `.env.example` utilise aussi 8080 |
| `DEVICE_TOKEN` | aucun | jeton de l'appareil `local` de la console (ANH-152), à côté des tablettes de la liste signée ([8.9](#89-la-liste-des-opérateurs-signée-anh-152)) | ≥ 16 caractères si exigé ; `UI_TOKEN`, son ancien nom, est lu quand il est absent ; les deux différents : refus de démarrer |
| `UI_TLS_CERT` | aucun | chemin du certificat de la console (PEM), tel que la console le voit | va avec `UI_TLS_KEY` : les deux, ou aucun. Obligatoire hors boucle locale. Renseigné, la console sert en TLS partout où elle écoute, boucle locale comprise |
| `UI_TLS_KEY` | aucun | chemin de sa clé privée (PEM, **sans phrase secrète**) | va avec `UI_TLS_CERT`. Un fichier absent, illisible, qui n'est pas la clé du certificat, ou protégé par une phrase secrète : la console refuse de démarrer et dit lequel (code 2) |
| `UI_TLS_NAMES` | aucun | adresses IPv4 et noms sous lesquels une tablette ouvre la console, ceux que porte le certificat, séparés par des virgules (`10.42.0.1,anheart.internal`) | chacun donne une origine acceptée par la WebSocket, en `https`, au port de la page. Refusée sans certificat (elle serait sans effet), et si une valeur n'est ni une adresse IPv4 ni un nom d'hôte |
| `OCCUPANCY_OCCUPIED_ENABLED` | `false` | autorise « personne à bord » | booléen ; reste `false` jusqu'au jalon M6 ; forcé à `false` quand les paramètres médicaux ne sont pas signés ([12.6](#126-les-paramètres-médicaux-signés-anh-139)) |
| `PROGRAMS_ENABLED` | `false` | autorise les séances programmées (jalon M5) | booléen ; forcé à `false` quand les paramètres médicaux ne sont pas signés |
| `PRESENCE_SOURCE` | `none` | caméra | `none`, `sim_empty`, `sim_occupied` |
| `SENSORS` | `ECG` | voies acquises et affichées | liste parmi `ECG,EDA,SpO2,RESP,EMG,LUX` ; `ECG` obligatoire |
| `MACHINE_API_KEY` | vide | clé de la machine sur le tableau de bord ; vide = pas de lien | - |
| `CONVEX_URL` | vide | hôte `.convex.site` | exigée si la clé est présente : `https://…` ou `http://localhost` / `http://127.0.0.1` |
| `RECORD_ROOT` | `data/records` | dossier des enregistrements de séance (relatif à `raspberry-pi/` s'il n'est pas absolu) | créé en mode 700 ; s'il est inutilisable, la console démarre et **refuse tout départ** ([15.4](#154-départ-refusé-sous-500-mo)) |
| `RECORD_LOCAL_RETENTION_DAYS` | `30` | durée de garde d'un enregistrement déposé **et** confirmé ; un enregistrement non déposé n'est jamais purgé | entier 0..3650 |
| `RECORD_MACHINE_ID` | `unassigned` | identifiant de la machine écrit dans le manifeste ; posé, la console ne prend que la liste des opérateurs de cette machine ([8.9](#89-la-liste-des-opérateurs-signée-anh-152)) | opaque : lettres ASCII, chiffres, `_`, `-` ; 128 caractères au plus ; jamais un nom ; l'identifiant de la machine sur le tableau de bord |
| `RECORD_ORGANIZATION_ID` | `unassigned` | identifiant de l'organisation écrit dans le manifeste | même règle |
| `HR_HARD_MAX_BPM`, `HR_CRITICAL_BPM`, `MIN_RIDER_AGE`, `MOTION_LIMITS_PATH` | - | **ne sont plus lues** (ANH-139) : les valeurs médicales viennent du fichier signé ([12.6](#126-les-paramètres-médicaux-signés-anh-139)). Une valeur non vide encore réglée est une **erreur de configuration** : la console refuse de démarrer, dit laquelle (`configuration: MIN_RIDER_AGE: n'est plus lue : la valeur est parameters.min_rider_age de config/medical_parameters.json, signe ; retirer cette cle du .env`) et sort avec le code 2, sur lequel le service ne la relance pas. Deux sources pour une valeur médicale, c'est la non signée qui finit appliquée | à retirer du `.env` |
| `ANHEART_SOFTWARE_VERSION` | - | **n'est plus lue.** La version écrite dans le manifeste (`software_version`) est le contenu de `raspberry-pi/VERSION` (`/app/VERSION` dans l'image), la même que celle de la page et du heartbeat ([section 14](#14-versions-et-compatibilité)). Une valeur encore réglée ne change rien et n'arrête plus le démarrage, même mal formée : la console l'écrit une fois dans son journal (`configuration: ANHEART_SOFTWARE_VERSION is set and no longer read`) | - |
| `RECORD_DRIVE_SDK_FRAMES` | `false` | diagnostic de banc de la liaison variateur : enregistre aussi les appels du SDK Modbus avec leurs octets (chaque demande envoyée, chaque fragment reçu), en plus des transactions de registre. Environ 0,95 Mo par minute au lieu de 0,2 Mo avec le vrai pilote ([15.2](#152-aucune-écriture-dans-la-boucle)) ; sans effet sur le simulateur | `true` ou `false` |

Les limites anti-nausée ne sont plus dans un fichier à part ni dans une clé :
elles sont les `motion_limits` du fichier médical signé ([12.6](#126-les-paramètres-médicaux-signés-anh-139)).

### 12.2 Minimum pour une simulation complète

```bash
cd raspberry-pi
MOTOR_BACKEND=sim ECG_SOURCE=sim ARM_RADIUS_M=1.5 .venv/bin/python -m src.local_panel
```

Sans fichier `.env`, la page écoute sur `http://127.0.0.1:8080/` (défaut du
code et `.env.example`). `UI_PORT` permet de choisir un autre port. Si une
des trois clés manque, la console affiche une ligne `configuration: CLE: raison`
par clé fautive et sort avec le code 2.

### 12.3 Clés lues hors du code Python

Deux clés des fichiers `.env` ne sont pas lues par `src/local_config.py` :

| Clé | Lue par | Rôle |
|---|---|---|
| `BITALINO_MAC` | `scripts/pi/bind-bitalino.sh` (lancé par le service du Pi), `scripts/pi/preflight.sh`, `scripts/pair_device.sh` | adresse du BITalino appairé ; sur le Pi, le service lie `BITALINO_ADDRESS` (`/dev/rfcommN`) à cette adresse avant chaque démarrage de la console, qui n'a pas le droit de le faire elle-même ([pi-image.md](pi-image.md#sous-quel-compte)) |
| `MPLBACKEND` | matplotlib (importé par BioSPPy), dans l'environnement du processus | `Agg` : pas d'affichage graphique. Le `Dockerfile` la fixe lui-même ; sur le Pi, le service la transmet aussi depuis `/etc/anheart/anheart.env` |

Les clés de l'ancien enregistreur (`SAMPLE_RATE`, `OUTPUT_SAMPLE_RATE`,
`BATCH_INTERVAL_MS`, `HEARTBEAT_INTERVAL_S`, `BUFFER_DB_PATH`, `LOG_LEVEL`) ne
sont plus lues par rien : restées dans un `.env` existant, elles sont ignorées.
Le niveau de journalisation de la console est fixe (`INFO`).

### 12.4 L'horloge murale et le journal de la console

Aucune clé de `.env` ne règle ce qui suit : l'heure et le journal du système
sont réglés par l'installation du Pi ([pi-image.md](pi-image.md#lheure)), et la
console lit ce qu'elle y trouve.

> **Vérifié, et pas vérifié.** Tout ce que fait la console est couvert par les
> tests automatiques, avec un état d'horloge que le test décide
> (`tests/test_wall_clock.py`, `tests/test_wall_clock_console.py`,
> `tests/test_log_format.py`). L'appel au noyau lui-même tourne sur Linux dans
> la CI, et dans l'image de la console sur arm64, où sa réponse est comparée à
> celle de `timedatectl` ([pi-image.md](pi-image.md#5-ce-que-la-ci-vérifie)).
> Rien n'a été constaté sur un vrai Pi : l'essai de coupure secteur
> ([pi-image.md](pi-image.md#essai-de-coupure-secteur--à-faire-au-banc)) n'est
> pas fait.

**Deux horloges, deux rôles, et cela ne change pas.** L'horloge monotone règle
tout ce qui décide : le tic, les délais, les rampes, le superviseur
(`src/clock.py`). L'horloge murale ne fait que dater ce qui quitte la machine.
Rien de ce qui suit n'entre dans le tic de contrôle, ni dans une règle de
sécurité, ni dans une durée.

**Ce que la console lit.** `src/wall_clock.py` demande au noyau l'état de son
horloge (`adjtimex`, sans rien y changer) : c'est là que le service de temps du
Pi, `chrony`, publie s'il est synchronisé, l'erreur qu'il estime et l'erreur
qu'il garantit. La règle est celle de `timedatectl` : l'horloge est tenue quand
l'erreur garantie est sous 16 secondes, la valeur que le noyau garde pour une
horloge dont personne ne répond. L'appel est cherché une fois dans la
bibliothèque C, à la première lecture ; une lecture prend quelques
microsecondes, et un test en tient la médiane sous 5 ms. La lecture se fait
une fois au démarrage, puis toutes les 10 secondes dans une tâche à elle (`clock_step`,
[3.1](#31-les-tâches-de-la-console)) ; tout le reste lit la dernière réponse en
mémoire.

| État | Quand | Page (ligne `horloge` sous les pastilles) | `clocks.wall_trusted` | Départ de banc | Départ avec une personne à bord |
|---|---|---|---|---|---|
| `synchronised` | un service de temps tient l'horloge | `horloge synchronisee · erreur estimee 0.4 ms, erreur au plus 45.0 ms` | `true` | accepté | accepté |
| `unsynchronised` | aucune source de temps jointe depuis l'allumage du Pi, ou plus depuis longtemps | `horloge NON FIABLE · aucune source de temps jointe : ...`, en orange | `false` | accepté, et l'opérateur est prévenu | **refusé** |
| `unreadable` | sur un Pi, l'état n'a pas pu être lu (appel refusé par le système, sonde en panne, système dont le `long` du C n'a pas 8 octets : la structure du noyau n'y est pas lue) | `horloge NON VERIFIEE · etat de l'horloge illisible (...)`, en orange | `false` | accepté, et l'opérateur est prévenu | **refusé** |
| (pas d'état) | la console ne tourne pas sous Linux : le Mac du banc et des développeurs. Aucun moyen de poser la question | ligne vide | `null` | accepté ; le pré-vol l'avertit (ANH-142) | **refusé par le pré-vol** (ANH-142) : erreur inconnue ; averti seulement avec `MOTOR_BACKEND=sim` |

**Hors Linux, la console ne juge pas son horloge.** L'appel qu'elle fait
n'existe que sous Linux (`system_probe`, `src/wall_clock.py`). Sur un Mac elle
l'écrit une fois dans son journal au démarrage (`wall clock: not judged on this
system`), n'affiche pas la ligne, et ses manifestes portent
`wall_trusted: null` : « non jugée », jamais « fiable ». Depuis ANH-142, le
pré-vol ([4.2](#le-pré-vol-anh-142)) tient cette erreur inconnue pour rouge
avec une personne à bord et orange au banc : EX-2 exige une erreur connue et
sous 5 s, et la rigueur l'emporte sur la commodité d'un poste de
développement. Le Pi, où une personne sera à bord, juge toujours : un état
illisible y refuse.

Ce que l'opérateur lit, mot pour mot :

* au départ d'une séance de banc, dans la liste des événements (événement
  `recording`, qui n'est pas écrit dans l'enregistrement : son manifeste le dit
  déjà) : `horloge murale non fiable (<motif>) : les dates de l'enregistrement
  de cette seance ne sont pas sures, et son manifeste le dit. La seance et la
  securite continuent.` ;
* au refus d'un départ avec une personne à bord : `demarrage refuse : horloge
  murale non fiable (<motif>). Avec une personne a bord, l'enregistrement de la
  seance doit etre date par une horloge synchronisee : retablir le reseau du Pi
  et attendre que la ligne horloge de la console dise synchronisee`.

**Ce que cela ne fait pas.**

* **L'écart mesuré n'est pas écrit dans le manifeste.** `clocks.ntp_offset_s`
  reste `null` : la console ne connaît pas l'écart signé que `chrony` mesure
  (il faudrait l'interroger), et n'écrit pas un nombre qu'elle n'a pas lu. Les
  deux erreurs que le noyau publie sont sur la page et dans `/api/panel`
  (`wall_clock.estimated_error_s`, `wall_clock.max_error_s`), pas dans
  l'enregistrement.
* **Une horloge qui se dérègle ou se règle pendant une séance** ne change pas
  le manifeste déjà écrit : `wall_trusted` dit ce que valait l'horloge à
  l'ouverture de l'enregistrement. La fin (`ended_at`) est datée par l'horloge
  du moment.
* **Une horloge temps réel ne suffit pas** : sans réseau, la console dit
  « NON FIABLE » même si le Pi en a une
  ([pi-image.md](pi-image.md#lheure)).
* **Le tableau de bord en apprend l'erreur estimée** (`clock_offset_s`
  du battement de cœur, ANH-148), depuis le contrat 1.14 si un service de
  temps tient l'horloge (`clock_trusted`) et l'erreur qu'il garantit
  (`clock_max_error_s`), et le verdict du dernier pré-vol (`preflight_last`).
  Le même battement porte depuis 1.14 l'état de la chaîne STO lu au dernier
  tic (`sto_state`, `sto_source`, ANH-92). Ces quatre champs ne partent que
  vers un serveur qui a annoncé 1.14 ou plus : un serveur antérieur refuse un
  champ de santé qu'il ne connaît pas (`HEALTH_STATE_FIELDS`, `health_for`) ;
  un 400 à un heartbeat qui les portait fait oublier la version annoncée, et
  le suivant part sans eux. Le pré-vol (ANH-142, [4.2](#le-pré-vol-anh-142)) juge
  l'horloge avec les autres contrôles : avec une personne à bord, l'erreur
  garantie doit rester sous 5 s.

**Le journal de la console.** Tout ce que la console journalise sort sur
l'erreur standard, un objet JSON par ligne (`src/log_format.py`) :

```json
{"ts": "2026-10-10T16:21:04.512Z", "level": "WARNING", "logger": "src.wall_clock", "event": "wall clock: unsynchronised (aucune source de temps jointe : l'heure peut etre fausse de la duree pendant laquelle le Pi etait eteint)"}
```

| Champ | Contenu |
|---|---|
| `ts` | l'heure UTC du message, sur l'horloge murale : elle ne vaut pas mieux que cette horloge |
| `level` | `INFO`, `WARNING`, `ERROR` ou `CRITICAL` |
| `logger` | le module qui parle |
| `event` | ce qui s'est passé : la phrase du module, avec ses valeurs dans le texte |
| `exception` | la trace d'une erreur, quand il y en a une ; absent sinon |

Sur le Pi, c'est le journal du service, gardé sur le disque et borné à 200 Mo
par l'installation ([pi-image.md](pi-image.md#le-journal-du-système)).

**Pas de donnée de santé dans le journal.** Aucune fréquence cardiaque, aucune
valeur tirée des échantillons d'une voie, rien qui identifie un passager n'est
remis à un journaliseur. C'est tenu de deux façons
(`tests/test_log_format.py`, avec `tests/test_runtime_log_privacy.py` pour le
runtime) :

* chaque appel de journalisation de `src/` est relu : son format est un texte
  fixe, et aucun des noms qu'on lui passe ne désigne une fréquence cardiaque,
  une valeur d'échantillon ou un passager ;
* une vraie console est menée là où ces données existent (un passager refusé
  pour son âge, une personne à bord dont la fréquence cardiaque déclenche un
  verdict cardiaque), tout ce qu'elle journalise est capté : le verdict y est,
  par le nom de sa règle, sans la fréquence, sans l'âge, sans le programme.

Ce que le journal porte quand même, et qui n'est pas une donnée de santé : les
deux paliers cardiaques de la configuration dans la bannière de démarrage
(`paliers 148/158 bpm`, un réglage de la machine) ; le nom de la règle d'un
verdict (`hr_critical`) ; l'identifiant de séance d'un lancement venu du
tableau de bord ; l'adresse du BITalino ; et **le nom saisi par l'opérateur**
dans trois lignes (attestation, acquittement, acquittement de la caméra), que
l'enregistrement, lui, remplace par un alias. Une exception imprévue est
journalisée avec son texte, quel qu'il soit. La voie sans signal est encore
nommée (`Channel ... has no analog signal`), sans les deux mesures que cette
ligne portait.

### 12.5 La page en TLS hors de la boucle locale

Ticket ANH-151, lot TLS, 10 octobre 2026. **Écrit et testé dans la gate du Pi ;
pas actif sur un Pi installé**, où la page écoute sur la boucle locale
([pi-image.md](pi-image.md#le-certificat-de-la-console)). Aucune tablette
réelle n'a ouvert la page en TLS.

**La règle.** Hors de la boucle locale, la page, les commandes et le jeton
traversent un réseau, et ils le traversent en TLS ou pas du tout :

| `UI_HOST` | `UI_TLS_CERT` et `UI_TLS_KEY` | Ce que fait la console |
|---|---|---|
| boucle locale (`127.0.0.1`, `::1`, `localhost`) | absents | HTTP en clair, comme avant : développement, simulateur, tests, écran du Pi |
| boucle locale | présents | TLS, sur la boucle locale aussi |
| toute autre adresse | présents | TLS |
| toute autre adresse | absents | **refuse de démarrer**, code 2 : `configuration: UI_HOST/UI_TLS_CERT/UI_TLS_KEY: refusing to serve the operator interface on '…' in clear HTTP: …` |

Il y a **un seul port et un seul transport**. Une console qui a un certificat
ne parle que TLS sur `UI_PORT` : aucun second port en clair n'existe à côté,
et rien ne répond à une requête en clair par une redirection. Un client qui
parle HTTP en clair à ce port échoue à la poignée de main et sa connexion est
fermée, sans réponse HTTP et sans ligne dans le journal
(`tests/test_console_tls.py`). La console n'envoie pas non plus l'en-tête
`Strict-Transport-Security` : il retirerait à l'opérateur, le jour où le
certificat a expiré et où il faut arrêter la machine, le moyen de passer
l'avertissement du navigateur.

**Le certificat est lu une fois, au démarrage.** Le point d'entrée ouvre les
deux fichiers avant de construire quoi que ce soit de la console : un
certificat qu'elle ne peut pas servir est une erreur de configuration comme
les autres, dite avec le fichier en cause, et la console sort avec le code 2,
sur lequel le service ne la relance pas. Les messages (clé
`UI_TLS_CERT/UI_TLS_KEY`) :

| Message | Cause |
|---|---|
| `the certificate <chemin> is not a file the console can see` (ou `the private key …`) | fichier absent, ou dossier non monté dans le conteneur |
| `the private key <chemin> cannot be read: Permission denied` | droits du fichier, compte de la console |
| `<chemin> holds no PEM certificate` / `holds no PEM private key` | les deux chemins inversés, ou un autre fichier |
| `the private key <chemin> is not the one of the certificate <chemin>` | clé et certificat de deux générations différentes |
| `the private key <chemin> is protected by a passphrase: …` | la console démarre sans personne : une clé à phrase secrète est refusée, jamais demandée au terminal |
| `the TLS library refuses <certificat> with <clé>: …` | fichier abîmé |

Aucun de ces messages ne cite le contenu d'un fichier. Ensuite la console garde
son certificat en mémoire : rien, sur le fil de la boucle de contrôle, n'attend
jamais ces fichiers, et les remplacer ou les supprimer sous une console qui
tourne ne change rien avant son prochain démarrage.

**Les dates ne sont pas jugées par la console.** Un certificat expiré est servi
comme un autre : c'est la tablette qui le juge, avec sa propre horloge. Une
console qui refuserait de démarrer ou de servir parce que son certificat a
expiré ferait d'un renouvellement en retard une machine que plus personne ne
peut joindre, et parierait cela sur l'horloge d'un Pi sans pile. Ce qui
prévient de l'échéance est `scripts/pi/make_console_tls.sh --check`
([pi-image.md](pi-image.md#renouveler)). Ce que cela donne pour une séance en
cours est en [securite.md, section 11](securite.md#11-la-console-en-tls-hors-de-la-boucle-locale-anh-151).

**La WebSocket.** Elle passe par le même port, donc en TLS (`wss`), avec les
deux mêmes contrôles qu'avant, faits avant l'acceptation : le jeton et
l'en-tête `Origin`. Une console qui sert son certificat n'accepte que des
origines `https` : celle de `UI_HOST` et celles de `UI_TLS_NAMES`, au port de
la page (sans le port quand c'est 443, comme l'écrit un navigateur). L'origine
`http` de sa propre adresse est refusée comme celle d'un inconnu. Une console
en clair, donc en boucle locale, garde les origines qu'elle acceptait.

**Le jeton dans l'URL de la WebSocket.** Un navigateur ne peut pas poser
d'en-tête sur une WebSocket : le jeton y voyage en paramètre `?token=`. Hors de
la boucle locale, cette URL ne circule qu'à l'intérieur de TLS, et la console
ne tient pas de journal d'accès : le jeton n'est lisible ni sur le réseau ni
dans le journal du service. Il reste visible sur la tablette elle-même (outils
du navigateur), comme tout ce que la page détient.

**Réglages TLS.** TLS 1.2 au minimum, suites par défaut de la bibliothèque,
aucun certificat demandé au client : qui a le droit de parler à la console
reste l'affaire du jeton, et demain de l'authentification de l'opérateur.
`UI_HOST` peut être l'adresse du point d'accès ou `0.0.0.0` ; dans le second
cas, `UI_TLS_NAMES` est nécessaire pour que la page ouverte à l'adresse du
point d'accès voie sa WebSocket acceptée.

`scripts/pi/preflight.sh` dit avant le démarrage ce que la console dirait :
`UI_HOST=… needs UI_TLS_CERT and UI_TLS_KEY`.

### 12.6 Les paramètres médicaux signés (ANH-139)

Aucune valeur médicale ne se règle dans un `.env`. Elles sont toutes dans
`config/medical_parameters.json`, signé, lu par `src/medical.py` : les
décisions et leur procédure sont dans
[securite.md, section 13](securite.md#13-décisions-médicales--un-fichier-signé-anh-139).
Ce qui suit est ce qu'en fait la console.

**Ce que le fichier règle, et qui le lit.** Valeurs du fichier livré, version
`0.1.0`, identiques à celles que le code portait avant lui :

| Membre de `parameters` | Valeur livrée | Lu par |
|---|---|---|
| `hr_hard_max_bpm` / `hr_critical_bpm` | 148 / 158 bpm | `LocalConfig.tiers` : les paliers du superviseur, ceux que chaque profil doit porter |
| `min_rider_age` | 18 ans | `LocalConfig.min_rider_age` : porte d'âge d'une séance programmée ([section 11](#11-lâge-minimum-du-passager)) |
| `occupied_ceiling_g` | 1,2 g résultant | `LocalConfig.ceiling_for(OCCUPIED)` ([4.1](#41-occupation-déclarée)) |
| `zone_ceiling_fraction` | 0,9 | `plan.ZONE_CEILING_FRACTION` : `zone_high ≤ 0,9 × FC max` |
| `hr_max_formula` | `tanaka` | `plan.hr_max_from_age` : 208 - 0,7 × âge |
| `motion_limits` | 0,25 tr/min de sortie/s ; 0,03 g/s ; 55 tr/min moteur ; 1,0 s | `LocalConfig.motion` (et `motion.default_motion_limits()` pour les tests et la simulation) : chaque rampe de consigne |
| `recovery_min_s` | 60 s | `plan.MIN_RECOVERY_S` : récupération minimale d'un profil, et celle d'une séance manuelle avec personne à bord |
| `cooldown_min_s` | 4 s | `plan.MIN_COOLDOWN_S` : retour au calme minimal d'un profil (refus `cooldown_too_short`), en plus de la rampe du variateur (`cooldown_faster_than_drive_ramp`, 4 s, réglage d'ingénierie qui reste dans le code) |

Le fichier est lu une fois, à l'import de `src/medical.py`, et ses octets sont
gardés : les valeurs appliquées et les octets dont la signature est vérifiée
sont les mêmes, quoi qu'il arrive ensuite au fichier sur le disque. Au
démarrage, `load_local_config` vérifie les paliers (100..220 bpm), l'âge
(10..100 ans) et les bornes du limiteur de mouvement, signés ou non. Un palier
ou un âge hors bornes est un problème de configuration (clé
`config/medical_parameters.json:<membre>`, code 2). Une limite de mouvement
hors bornes aussi (ANH-235) : clé `config/medical_parameters.json:motion_limits`,
et le refus nomme le membre à corriger, par exemple `g_rate (g_per_s) must be
finite and in (0, 0.5], got 0.6`. Aucune limite n'est jugée à l'import de
`src/training/motion.py` : le service ne relance pas une console sortie en
code 2, alors qu'il relancerait en boucle une erreur d'import (code 1). Vérifié
par un sous-processus `python -m src.local_panel` sur une copie du dépôt où
`g_per_s` vaut `0.6`.

**Au démarrage.**

| Cas | Ce que fait la console |
|---|---|
| Signature vérifiée avec `config/medical.pub` | démarrage normal ; `PROGRAMS_ENABLED` et `OCCUPANCY_OCCUPIED_ENABLED` valent ce que dit le `.env` |
| Signature absente ou illisible (`medical_parameters.sig`), qui ne se vérifie pas (un octet du fichier changé, une fin de ligne comprise), clé publique absente ou qui n'est pas une clé Ed25519 | **mode banc seulement** : voir ci-dessous |
| Fichier absent, illisible, qui n'est pas du JSON strict (UTF-8, sans membre en double, sans `NaN`), dont un membre manque, est inconnu ou n'a pas le bon type, ou dont un membre flottant contient un entier qu'aucun flottant ne représente | la console **ne démarre pas** : aucune valeur ne permet même une séance de banc (chaque rampe manuelle suit les limites de mouvement). L'erreur sort à l'import de `src/medical.py` (`MedicalParametersUnusableError`) ; la console la dit en une ligne `configuration: parametres medicaux inutilisables : ...`, sans trace, et sort en code 2, que le service ne relance pas (ANH-235). De même pour des profils livrés inutilisables sans magasin local (`configuration: the profile store cannot start: ...`), y compris quand c'est le fichier médical qui les fait refuser |
| Limite de mouvement hors bornes dans le fichier livré | la console **ne démarre pas**, en code de sortie 2, que le service ne relance pas : au-dessus des bornes du limiteur, problème de configuration `config/medical_parameters.json:motion_limits` qui nomme le membre ; nulle ou négative, refus du lecteur du fichier (ligne précédente), qui le nomme aussi |

**Le mode banc.** Quand la signature ne se vérifie pas :

* `PROGRAMS_ENABLED` et `OCCUPANCY_OCCUPIED_ENABLED` sont forcés à `false`, quoi
  que dise le `.env` ; `LocalConfig` refuse d'exister autrement ;
* une séance programmée, demandée à la console ou venue du tableau de bord, est
  refusée avec la phrase du mode banc : « parametres medicaux non signes
  (raison) : console en mode banc seulement, aucune seance programmee ni
  personne a bord ». Elle est dite avant `PROGRAMS_ENABLED=false`, puisque c'est
  la raison. La console continue d'interroger le tableau de bord en mode banc,
  pour qu'un lancement en attente soit refusé avec cette phrase plutôt que
  laissé en attente ; la route `/api/session/start` répond 403 avec la même
  phrase ;
* « personne à bord » en manuel est refusé avec « personne a bord refusee : »
  suivie de la même phrase ;
* la page affiche un bandeau rouge permanent « PARAMETRES MEDICAUX NON SIGNES »
  sur toutes les pages, et son pied de page dit
  « parametres medicaux 0.1.0 NON SIGNES » en rouge ;
* chaque enregistrement de séance s'ouvre sur un événement `warning` qui porte
  la même phrase, et son manifeste dit `medical_parameters_version:
  unsigned-sha256:<empreinte du fichier>` ;
* le heartbeat envoie `programsEnabled: false` et
  `medical_parameters_version: null` : le refus affiché sur le site dépend de
  la version inscrite sur le serveur ([securite.md, 13.3](securite.md#133-ce-que-fait-la-console-au-démarrage)) ;
* le journal de la console le dit au démarrage :
  `medical parameters: parametres medicaux non signes (...)`.

Une séance manuelle de banc (personne à bord : non) reste possible, aux valeurs
du fichier non signé : les limites de mouvement et les paliers qu'il porte
gouvernent alors une machine sans passager. Rien à la console ne lève le mode
banc : seul un fichier signé à nouveau, puis un redémarrage.

**La version, partout.** Signé, le fichier donne sa version (`0.1.0`) au pied de
page de la console, au heartbeat (`medical_parameters_version`, voir
[section 14](#14-versions-et-compatibilité)) et au manifeste de chaque
enregistrement ; la bannière de démarrage du journal la cite
(`parametres medicaux 0.1.0 signes`). `GET /api/panel` la sert dans
`medical_parameters` (`version`, `signed`, `issued_at`, `signed_by`, `warning`).
La fiche machine du site affiche la version annoncée par la console et son
statut par rapport à la version médicale de référence du serveur.

**Mettre à jour un Pi déjà installé.** Le `.env` d'un Pi installé avant ce
changement porte `MIN_RIDER_AGE=18` (le modèle `.env.pi.example` l'écrivait) et
peut-être `HR_HARD_MAX_BPM` ou `HR_CRITICAL_BPM` : retirer ces lignes de
`/etc/anheart/anheart.env` avant de démarrer la nouvelle version, sinon la
console refuse de démarrer et le dit. `sudo bash scripts/pi/preflight.sh` le
dit avant le démarrage (`FAIL  MIN_RIDER_AGE is no longer read: the medical
values are in config/medical_parameters.json, signed; remove this line`).
L'installateur ne réécrit jamais une configuration existante.

### 12.7 La configuration tenue par le tableau de bord (ANH-141)

Depuis le contrat 1.15, la configuration d'une machine se règle sur sa fiche
du site, et la console la reçoit signée. Le `.env` ne garde que ce qui
appartient au lieu et au Pi. Ce qui descend du site reste une proposition : la
console la revalide avec ses propres règles, et c'est elle qui décide de
l'appliquer.

**Ce qui vient du tableau de bord.** Les clés de
[`contracts/machine-config.json`](../contracts/machine-config.json), en deux
familles :

| Famille | Clés | Appliquée |
|---|---|---|
| exploitation | `name`, `location`, `SENSORS`, `MOTOR_PORT`, `MOTOR_SLAVE_ID`, `MODBUS_BAUDRATE`, `MODBUS_PARITY`, `MODBUS_TIMEOUT_S`, `MOTOR_REG_OFFSET`, `ECG_SOURCE`, `BITALINO_ADDRESS`, `PRESENCE_SOURCE`, `UI_PORT`, `GEAR_RATIO`, `RECORD_LOCAL_RETENTION_DAYS` | au repos, d'elle même, par un redémarrage contrôlé |
| sûreté | `MOTOR_BACKEND`, `MOTOR_MAX_RPM`, `ARM_RADIUS_M`, `LEG_TIP_RADIUS_M`, `COAST_TAU_S`, `PROGRAMS_ENABLED`, `OCCUPANCY_OCCUPIED_ENABLED` | au repos, quand un opérateur connecté à la console le confirme, puis par un redémarrage contrôlé |

**Ce qui reste dans le `.env`.** Les `local_keys` du contrat, chacune avec sa
raison : `MACHINE_API_KEY` et `CONVEX_URL` (le lien), `UI_HOST`,
`DEVICE_TOKEN` (ou `UI_TOKEN`), `UI_TLS_CERT`, `UI_TLS_KEY` et `UI_TLS_NAMES`
(le réseau du lieu et les fichiers du Pi), `STO_SOURCE` et `STO_DRIVE_INPUT`
(le câblage du retour de sûreté, déclaré sur place, jamais depuis le site),
`BITALINO_MIN_BATTERY_PCT`, `RECORD_ROOT`, `RECORD_MACHINE_ID`,
`RECORD_ORGANIZATION_ID` et `RECORD_DRIVE_SDK_FRAMES`. Les clés lues hors du
code Python ([12.3](#123-clés-lues-hors-du-code-python)) et le fichier
médical signé ([12.6](#126-les-paramètres-médicaux-signés-anh-139)) ne
changent pas.

**Le chemin d'une révision** (`src/config_sync.py`).

1. Un admin Anheart la propose sur la fiche de la machine. Une révision qui
   change une clé de sûreté est approuvée par un second admin Anheart ; Convex
   la refuse quand un verrou dépasse le niveau de validation du registre
   ([securite.md, 6](securite.md#6-avant-la-première-personne-à-bord), point 8).
2. La console interroge `GET /api/machine/config` **au repos seulement**
   (aucune séance, aucun départ en attente ou en cours d'armement, aucun
   lancement du site en main),
   à son démarrage puis au plus une fois par minute, et **seulement quand
   `RECORD_MACHINE_ID` est posé** : sans lui, elle ne saurait pas distinguer sa
   configuration de celle d'une autre machine, signée par la même clé. Elle ne
   demande, n'applique ni ne relit alors aucune configuration, tourne sur son
   `.env`, et le dit une fois au journal et sur la carte de la page Sécurité
   (`RECORD_MACHINE_ID non pose : aucune configuration du site n'est demandee
   ni appliquee, la console tourne sur son .env`).
3. Elle vérifie la signature avec la clé publique du catalogue avant de lire
   quoi que ce soit, puis le texte : une configuration, de cette machine, pas
   plus ancienne que la dernière
   prise, dont l'empreinte est celle de ses valeurs, et pas une révision plus
   ancienne que celle qu'elle applique.
4. Elle revalide chaque valeur avec `load_local_config` et ses clés locales,
   et les deux verrous contre le niveau signé avec la réponse :
   `PROGRAMS_ENABLED` demande `auto`, `OCCUPANCY_OCCUPIED_ENABLED` demande
   `occupied`. Une révision refusée laisse la configuration en vigueur telle
   qu'elle est et revient au site une fois, avec sa raison
   (`POST /api/machine/config/applied {revision, hash, refusal}`).
5. Une révision qui ne change que des clés d'exploitation est appliquée
   aussitôt. Une qui change une clé de sûreté attend, montrée sur la page
   Sécurité de la console avec chaque changement (`CLE : avant -> après`),
   jusqu'à ce qu'un opérateur connecté appuie sur **Appliquer la configuration
   de sûreté** (`POST /api/config/apply`, [console-locale.md](console-locale.md#carte--configuration-du-tableau-de-bord--anh-141)).
   À ce moment la console interroge le site de nouveau : si la révision n'est
   plus celle en vigueur, ou si le niveau signé avec la nouvelle réponse ne la
   permet plus, rien n'est appliqué.
6. Appliquer, c'est écrire la réponse telle qu'elle est venue, signature
   comprise, dans `data/config.applied.json` (sur le Pi
   `/var/lib/anheart/data/config.applied.json`) en un remplacement atomique
   (fichier privé, `fsync`, renommage), si la console est encore au repos une
   fois la réponse reçue : un départ en cours d'armement à ce moment fait
   attendre l'écriture jusqu'au repos suivant. Dès avant l'écriture et jusqu'au
   redémarrage, tout
   départ est refusé, manuel, de banc, programmé ou lancé du site
   (`demarrage refuse : redemarrage pour la nouvelle configuration en cours`,
   un lancement du site finit en échec avec cette raison) : aucune séance ne
   s'arme sur les valeurs que la console quitte. Une écriture qui n'aboutit
   pas, quelle qu'en soit la cause, lève ce refus ; une écriture réussie le
   garde jusqu'au redémarrage, déjà demandé avant d'être dit au journal. Puis la console redémarre au repos :
   code de sortie 75, écrit comme un arrêt propre, que le service relance
   (`Restart=on-failure`). Chaque configuration appliquée est donc un
   démarrage pour systemd : dix en 30 minutes, à la mise en service par
   exemple, font avec le démarrage de la console onze démarrages, au delà de
   `StartLimitBurst=10`, et laissent l'unité en échec, et
   le Pi ne redémarre pas de lui même. Espacer les approbations, ou sinon
   `sudo systemctl reset-failed anheart && sudo systemctl start anheart`
   ([pi-image.md](pi-image.md#le-chien-de-garde)). Le processus qui démarre sur la révision le dit au
   site (`POST /api/machine/config/applied {revision, hash}`) et en porte
   l'empreinte dans chaque heartbeat (`config_hash`) et dans le document de
   configuration de chaque enregistrement (`machine_config`, donc dans le
   `config_hash` de son manifeste, [section 15](#15-lenregistrement-de-séance-boîte-noire-locale)).

**À chaque démarrage.** La console relit `data/config.applied.json` et en
vérifie de nouveau la signature, la machine, l'empreinte et les valeurs : le
compte de la console peut écrire ses données, il ne peut pas signer pour
Anheart.

* Un fichier qui ne se vérifie pas : la console ne démarre pas, le dit
  (`configuration: data/config.applied.json '...' : le retirer pour revenir aux
  cles du .env`) et sort avec le code 2, sur lequel le service ne la relance
  pas.
* Une clé du tableau de bord encore réglée dans le `.env` est ignorée, et le
  journal le dit (`configuration: 'MOTOR_MAX_RPM' du .env ignoree : la
  configuration appliquee (data/config.applied.json) la fixe`).
* Un verrou au dessus du niveau signé avec le fichier est mis à faux
  (`configuration: 'PROGRAMS_ENABLED' au dessus du niveau de validation signe :
  mis a faux`). Chaque réponse porte le niveau du registre, quelle que soit la
  révision qu'elle porte : quand ce niveau ne permet plus un verrou de la
  révision appliquée (un niveau abaissé), la console garde cette réponse à
  côté, dans `data/config.level.json`, et redémarre au repos, ce verrou tenu à
  faux ; la révision appliquée reste la même. C'est la barrière, pas un
  changement de configuration : elle seule tient un verrou à faux sans
  confirmation. Un `config.level.json` qui ne se vérifie pas tient les deux
  verrous à faux.
* Un verrou tenu à faux **ne revient jamais de lui même** quand le registre
  relève le niveau : le rendre, c'est changer une clé de sûreté
  (`PROGRAMS_ENABLED : false -> true`), qui attend la confirmation d'un
  opérateur connecté, au repos, comme toute autre. De même, une révision qui
  met un verrou à faux change une clé de sûreté : elle attend aussi cette
  confirmation.
* Une console hors ligne n'apprend pas qu'un niveau a été abaissé : ses
  verrous restent au dernier niveau signé qu'elle a reçu, jusqu'à la réponse
  suivante. Aucun âge maximal de ce niveau n'est imposé aujourd'hui.
* Une console qui tourne sur son `.env` (aucune révision appliquée) n'a pas
  cette barrière : ses verrous sont ceux de son `.env`, que le niveau signé ne
  borne pas. C'était déjà le cas avant ANH-141 ; elle la reçoit avec la
  première révision appliquée.

**Ce que la page lit.** `GET /api/config` donne la révision appliquée et son
empreinte, le nom et le lieu (pastille **Machine** de la barre latérale,
`configuration .env` sans révision), la révision en attente et ses
changements, le dernier refus et le redémarrage demandé.

**Migration : une console sans `data/config.applied.json`.** Elle tourne sur
son `.env` comme avant, et rien ne la bloque :

* son démarrage ne change pas, son heartbeat dit `config_hash: null`, et la
  fiche du site affiche « En attente de la machine » tant qu'une révision
  approuvée n'est pas appliquée (« appliquée ≠ approuvée » est réservé à une
  révision appliquée dont le heartbeat donne une autre empreinte) ;
* sans lien (`MACHINE_API_KEY` vide), sans `RECORD_MACHINE_ID`, sans
  révision approuvée, ou face à un serveur antérieur à 1.15 (404), rien ne
  descend ;
* la première révision approuvée est comparée à ce que la console applique de
  son `.env` : les clés d'exploitation qui changent passent d'elles mêmes au
  repos, une clé de sûreté qui change attend un opérateur à la console ;
* revenir au `.env` : arrêter la console, retirer
  `/var/lib/anheart/data/config.applied.json` (et `config.level.json` s'il
  est là), la redémarrer. Tant qu'une
  révision approuvée existe sur le site, elle redescend au repos suivant.

### 12.8 La mise en service par code d'appairage (ANH-115)

Depuis le contrat 1.17, une console sans clé la reçoit par un code d'appairage au
lieu d'une clé copiée à la main ([convex.md](convex.md#lappairage-dune-console-contrat-117-anh-115)).
Le code ([`src/pairing.py`](../raspberry-pi/src/pairing.py)) :

* **L'écran.** Tant que la console n'a pas de clé, la page **Tableau de bord**
  commence par la carte **Mise en service : appairer la console** (`GET` et
  `POST /api/pairing`, derrière le jeton de la tablette comme toute route, sans
  opérateur connecté : aucune liste d'opérateurs n'existe avant l'appairage, et le
  code émis sur le site pour ce Pi est exigé). Une console qui a une clé répond
  **409** aux deux routes et ne montre pas la carte.
* **Le Pi.** Son numéro de série est lu dans `/run/anheart/serial-number`, où le service copie `/proc/device-tree/serial-number` à chaque démarrage (Docker cache l'original aux conteneurs),
  comparé comme le serveur le fait (sans espaces de tête ni de fin, en minuscules).
  Illisible : la carte le dit, et aucun appairage n'est possible.
* **L'adresse.** Le `CONVEX_URL` du `.env` de root (`/etc/anheart/anheart.env`),
  quand il est une adresse https, et rien d'autre : aucune adresse ne se tape sur
  l'écran. Le domaine `.convex.site` est partagé par tous les clients de Convex :
  un compte gratuit y sert sa propre route d'appairage, qui accepterait n'importe
  quel code. Une console appairée à ce serveur lui enverrait ses séances et ses
  enregistrements, et pourrait recevoir de lui des départs. Sans `CONVEX_URL`, la
  carte dit « adresse du tableau de bord non configuree : la poser dans
  /etc/anheart/anheart.env (CONVEX_URL) puis redemarrer » et n'offre aucun
  appairage. L'installation pose l'adresse ([pi-image.md](pi-image.md)) ; le modèle
  de développement `.env.example` la laisse vide, à renseigner.
* **L'appel.** `POST /api/machine/pair {code, serialPi}` avec l'en-tête du contrat
  et sans clé. La réponse est refusée, et rien n'est écrit, si sa clé ou son
  identifiant sont mal formés, si le préfixe qu'elle donne de la clé n'est pas
  exactement `anh1.` et 8 caractères hexadécimaux du début de cette clé (le serveur
  ne peut pas faire afficher la clé entière), ou si son `convexUrl` n'est pas
  l'origine https à laquelle la console vient de parler. Un `RECORD_MACHINE_ID` du `.env` autre que
  la machine du code : refus, rien n'est écrit, et la carte dit de corriger le
  `.env` puis de demander un nouveau code (le serveur a déjà donné une clé et
  révoqué les autres). Le code tapé n'est ni gardé, ni journalisé, ni renvoyé ; la
  clé n'est montrée que par son préfixe.
* **Le fichier.** `data/machine.env` (`/var/lib/anheart/data/machine.env` sur un
  Pi installé), au compte de la console, mode 600, écrit d'un coup : fichier
  temporaire créé privé, vidé sur le disque, renommé par dessus, puis le dossier
  vidé ; un lien à sa place est refusé. Trois lignes, et rien d'autre :
  `MACHINE_API_KEY`, `CONVEX_URL`, `RECORD_MACHINE_ID`. Pas dans
  `/etc/anheart/anheart.env` : celui-ci appartient à root, porte les limites que la
  console applique, et la console ne doit jamais pouvoir l'écrire.
* **Au démarrage.** Le fichier est lu par un analyseur strict : exactement ces
  trois clés, une fois chacune, sans guillemets, espaces ni rien qu'un shell
  étendrait, une clé bien formée, une origine https, un identifiant. Tout autre
  contenu fait ignorer le fichier, avec une ligne au journal, et la console démarre
  sans clé : le fichier ne peut jamais régler une clé de sûreté. Le fichier est
  ouvert d'abord, sans suivre de lien et sans attendre, puis jugé sur ce qui a été
  ouvert (un fichier ordinaire, 1 Kio au plus) : un tube glissé à sa place ne
  bloque pas le démarrage. Les trois clés sont prises ensemble ou pas du tout :
  un `.env` qui règle sa propre `MACHINE_API_KEY`, un autre `RECORD_MACHINE_ID` ou
  un autre `CONVEX_URL` fait laisser le fichier de côté, entier, avec un
  avertissement. Une clé d'une machine n'est jamais envoyée avec l'identifiant
  d'une autre, ni à un autre déploiement.
* **Ensuite.** La console redémarre au repos (le redémarrage contrôlé, code 75) et
  revient reliée au tableau de bord. Deux étapes de la mise en service ne sont pas
  encore les siennes, et la carte les liste comme à faire : l'inscription au
  service de mise à jour (ANH-169) et le réseau de la console avec son mot de
  passe (ANH-151).

**Désappairer une console** : l'arrêter au repos, retirer `/var/lib/anheart/data/machine.env` (`raspberry-pi/data/machine.env` sur un poste de développement), la redémarrer (`sudo systemctl restart anheart`), puis **Révoquer** la clé sur la fiche de la machine, carte **Clés de la machine** : la console redémarre sans clé, sur son écran de mise en service, et la clé qu'elle tenait n'ouvre plus rien.

### 12.9 Les contrôles de mise en service (ANH-115, contrat 1.18)

Une console appairée, qui juge son pré-vol, offre sa mise en service, page
Pre-vol ([console-locale.md, section 17](console-locale.md#17-page--pre-vol--anh-142)) :
`src/commissioning.py`, la carte et ses routes `src/web/commissioning_routes.py`.

* **La liste.** `COMMISSIONING_CONTROLS` est `CONTROLS` du pré-vol, dans son
  ordre, jugé au banc, avec l'horloge, le BITalino et les paramètres médicaux
  rouges quand ils ne tiennent pas (`RAISED`). `src/training/preflight.py`
  n'est pas modifié : ses règles du banc et son verrou « personne à bord »
  restent les siennes, et `tests/test_commissioning.py` épingle sa liste
  colonne par colonne : identifiant, libellé, sévérités, délai et la fonction
  qui juge chaque contrôle. Trois contrôles de plus : `sto_source`, `sto_ready`
  (`check_sto_ready`, ou un pont déclaré au banc), `drive_limits`
  (`read_limits` puis `check_limits`, sous le plafond `max_motor_hz` de
  l'armement). La liste porte chaque contrôle que le tableau de bord exige
  (`required_controls` du contrat).
* **Au repos.** D'abord l'attente de roue libre (`CoastDownHold`, ANH-92),
  par `CommissioningSetup.coasting`, qui n'a pas de valeur par défaut :
  `build_panel` donne celle du runtime et son temps restant (`coast_words`),
  dans les mots d'un départ refusé. Elle passe la première, comme pour un
  départ : une fin de séance dure l'attente, et l'attente est la raison.
  **Une mise en service est refusée pendant l'attente de roue libre** : après
  une coupure secteur ou une ouverture du STO, RFRD lit 0 étage coupé alors
  que le bras peut encore tourner. Puis la règle de la console (`at_rest`, la
  même que `catalog_at_rest`, que gardent le catalogue, la liste d'opérateurs
  et la configuration) : aucune séance, aucun départ attendu ni en cours
  d'armement, aucun lancement du tableau de bord en main ; l'instantané seul
  reste en REPOS pendant qu'un départ s'arme. Puis celle du contrôle
  `drive_state` : console en REPOS, variateur ni en défaut ni en marche,
  moteur à 0. Les trois sont demandées avant de partir, à chaque attente de
  la passe, juste avant la lecture du variateur et juste avant l'envoi.
  Reste : une lecture qui chevauche un armement commencé pendant elle, une
  lecture sans effet sous le verrou du variateur.
* **La lecture du variateur** passe par le `backend` de la console, celui du
  runtime et de son enregistreur : une lecture des cinq registres, sérialisée
  avec les autres échanges par le verrou du client ATV320, rien d'écrit. Ces
  cinq lectures partent hors de l'ordonnancement de `StoReadGate` ; une
  lecture qui échoue peut verrouiller un FREEZE `loop_stall` au repos, comme
  tout échange qui échoue.
* **La date de l'attestation** envoyée est la fin des contrôles (`ranAt`),
  moins le temps écoulé depuis l'attestation sur l'horloge monotone
  (`attested_at`), donc jamais après elle, et jamais sa propre date : un Pi
  démarre sur l'heure de son dernier arrêt (fake-hwclock), et une attestation
  donnée avant que le service de temps règle l'horloge dirait cette heure, à
  des jours près. Sur l'image, cette horloge restaurée rend rare le refus
  « horloge pas à l'heure » (`MIN_DATE_MS`) ; c'est le contrôle `clock`,
  rouge en mise en service, qui juge la date de la fin des contrôles.
* **L'envoi** prend le transport du lien (`PacedTransport`), lié une fois le
  lien construit (`CommissioningDesk.bind`), et seulement vers un tableau de
  bord qui a annoncé 1.18 ou plus dans son dernier battement de cœur. Le
  rapport, encodé comme le transport l'encode (`json.dumps`), tient dans
  `MAX_BODY_BYTES` : les raisons sont raccourcies de même, de moitié à chaque
  fois, jusqu'à ce qu'il tienne ; tout caractère des catégories Unicode que
  le tableau de bord refuse (Cc, Cf, Zl, Zp) y devient une espace
  (`FORBIDDEN_CATEGORIES`). Aucune mise en service ne part d'une console dont
  l'horloge, ou l'attestation, est d'avant le 1er janvier 2026
  (`MIN_DATE_MS`) : le tableau de bord la refuserait.

---

## 13. Le contrat de code strict et la gate

Le contrat complet est dans `.claude/skills/anheart-strict-python/SKILL.md`
(copie dans `.agents/`). En résumé :

1. **Unités typées** : jamais de nombre nu pour une grandeur physique ;
   `MotorRpm` et `OutputRpm` sont des types distincts.
2. **Interdits** : `Any` (explicite ou implicite), `dict`/`list` nus dans les
   signatures, `str` porteur de sens (utiliser une `Enum`), `# type: ignore` sans
   code, `assert` comme contrôle de flux, lecture directe de l'horloge.
3. **Erreurs** : `Result[T, E]` avec unions fermées dans les chemins moteur et
   sécurité ; chaque `match` se termine par `assert_never` (dans un dernier
   cas générique, ou après le `match` par `raise assert_never(sujet)` quand
   chaque cas rend une valeur), si bien qu'une nouvelle variante d'erreur casse
   la vérification de types partout où elle n'est pas traitée.
4. **Horloge injectée** partout (`src/clock.py`).
5. **Une bibliothèque non typée = un seul module** qui l'importe, avec un stub
   écrit à la main dans `stubs/` (`bitalino`, `biosppy`, `scipy`, `pymodbus`,
   `pyftdi`, pyobjc).
6. **Analyser à la frontière matérielle**, faire confiance aux types derrière.
7. **100 % des branches** sur la chaîne de sécurité ; `# pragma: no cover` n'y
   est pas accepté. Les tests de propriétés (`hypothesis`) portent les vraies
   garanties.
8. **Invariants de sécurité** : la sécurité l'emporte toujours sur la loi de
   commande ; mesures fraîches seulement ; keepalive en premier ; ne jamais
   supposer l'état du variateur au démarrage ; aucun réarmement automatique de
   défaut ; les verdicts verrouillés exigent un acquittement. Les avertissements
   non verrouillés laissent la consigne suivre de nouveau seule la régulation
   ou la cible tant que le bras tourne ; une consigne revenue à 0 en cours de
   séance sans que personne l'ait demandé termine la séance (section 5) ; rien
   ne bloque la boucle.

La règle 10 du contrat donne quatre formes d'écriture que l'analyse statique
du dépôt accepte comme les vérificateurs de types : `match` qui rend une
valeur terminé par `raise assert_never(sujet)`, motif de classe qui lit le
champ sur la valeur reconnue, membre de protocole abstrait dont la
documentation est le seul corps, jamais deux modules qui s'importent l'un
l'autre. Elles sont détaillées dans
[framework-de-test.md, « Traiter un constat »](framework-de-test.md#analyse-statique-externe--codeql-anh-196).

Exceptions en cours (dans `pyproject.toml`) : `signal_processing.py` et
`scripts/` sont hors vérification de types, alors que le premier calcule la FC
de régulation. Plus aucun fichier de la chaîne de sécurité n'est hors de la
porte de couverture : la liste `coverage_pending` est vide, et
`tests/test_typing_contract.py` échoue si un fichier y revient.

### La gate

Depuis `raspberry-pi/` :

```bash
./scripts/check.sh
```

Elle enchaîne, en continuant même après un échec :

```bash
.venv/bin/python -m ruff check .
.venv/bin/python -m ruff format --check .
.venv/bin/basedpyright
.venv/bin/python -m mypy .
.venv/bin/python -m pytest --cov --cov-branch --cov-fail-under=100
```

et affiche `GATE PASSED` ou `GATE FAILED: <étapes>`. Le script est suivi avec
le mode exécutable `100755` ; `bash scripts/check.sh` reste possible. Les tests
marqués `hardware` (BITalino ou ATV320 branché) sont exclus par défaut
(`-m 'not hardware'`). Pour le nombre de tests du checkout courant :
`.venv/bin/python -m pytest --collect-only -q`.

Résultat historique du 2026-10-01 sur macOS (Apple silicon, Python 3.12.13), sans
matériel : ruff et le format passent, basedpyright « 0 errors, 0 warnings »,
mypy « Success: no issues found in 129 source files », **3187 tests passés**,
couverture de branches **100,00 %** sur le périmètre de la gate, `GATE PASSED`,
en 21 min 26 s pour les tests (machine chargée par d'autres processus ce
jour-là ; la durée varie).

---

## 14. Versions et compatibilité

`src/contract.py`. Le contrat entre la console et Convex porte un numéro
`majeure.mineure` (aujourd'hui `1.16`). Sa définition unique est
[`contracts/machine-api.json`](../contracts/machine-api.json) à la racine du
dépôt ; la description complète des règles est dans
[convex.md](convex.md#11-versions-et-compatibilité).

Ce que fait la console :

* **Chaque requête** porte l'en-tête `X-Anheart-Contract: 1.18`. Il est posé sur
  le client HTTP lui-même, pas requête par requête : aucune ne peut partir sans.
* **Chaque heartbeat** porte `software_version`, `contract_version`,
  `medical_parameters_version` et `config_hash`. `medical_parameters_version`
  est la version du fichier médical quand sa signature a été vérifiée au
  démarrage (`0.1.0` pour le fichier livré), `null` sinon : un fichier non
  signé ne garantit aucune version ([12.6](#126-les-paramètres-médicaux-signés-anh-139)).
  `config_hash` est l'empreinte de la révision de configuration du tableau de
  bord que la console applique (le `hash` du texte signé,
  [12.7](#127-la-configuration-tenue-par-le-tableau-de-bord-anh-141)), `null`
  pour une console qui tourne sur son `.env`.
* **Chaque réponse de heartbeat** annonce `server_contract_version`. Sans version
  lisible de la même majeure, la pastille Serveur ne peut pas lire `joignable`,
  même sans programmes. Une interrogation réussie ne remplace pas cette preuve.
  Un échec du heartbeat reste indiqué dans le motif même si les autres envois
  réussissent ; le prochain heartbeat compatible efface ce motif.
* **Chaque réponse HTTP** est lue en flux avec une limite de 1 Mio, succès et
  erreurs compris, y compris après un dépôt de fichier. La connexion de réponse
  est fermée après lecture, refus ou interruption. Le client demande une réponse
  sans compression et refuse une compression non demandée avant de lire le corps,
  afin que cette limite borne aussi la mémoire de décodage.
* **La version logicielle** est lue une fois, au démarrage, dans le fichier
  `raspberry-pi/VERSION` (`/app/VERSION` dans l'image Docker). Le dépôt y porte
  le tag de la dernière version préparée (`pi-1.0.0` aujourd'hui, `pi-0.0.0-dev`
  avant la première release) ; le script de release (`scripts/release.sh`, voir
  [release.md](release.md)) y écrit le tag de chaque version. Fichier absent, illisible ou mal formé : la console démarre
  quand même et annonce `pi-unknown`, jamais une version devinée. Cette valeur
  unique sert trois fois : la page l'affiche (pastille **Version**), chaque
  heartbeat l'annonce, et le manifeste de chaque enregistrement de séance la
  porte (`software_version`). Aucune variable d'environnement ne la règle :
  `ANHEART_SOFTWARE_VERSION`, qui réglait autrefois celle du manifeste seul,
  n'est plus lue ([12.1](#121-clés-lues-par-la-console-srclocal_configpy)).
* **Un départ revérifié à la confirmation** (contrat 1.5, ANH-144) : Convex
  revérifie le lancement quand la console demande `training/start`, avant que
  le Pi soumette ou arme sa commande. Un 409 avec un code `arming_refusals`
  clôt le lancement côté Convex ; la console affiche le code stable et ne
  poste pas de `/training/end`. Une réponse retenue ou une route inconnue ne
  permet pas non plus d'armer ; le poll peut présenter le lancement de nouveau.
  Après un 2xx, le Pi soumet et arme à travers ses contrôles locaux, puis
  marque le curseur déjà confirmé ([8.3](#83-ce-que-chaque-réponse-fait-au-curseur)).
* **Le retour du passager** (contrat 1.7, ANH-146) : la console ne l'envoie
  qu'à un serveur dont le dernier heartbeat a annoncé 1.7 ou une mineure plus
  récente de la même majeure, et face à un serveur plus ancien elle n'envoie
  rien et le dit sur la carte ([console-locale.md](console-locale.md#carte--retour-du-passager--anh-146)).
  L'ordre de déploiement est donc Convex d'abord, puis l'image du Pi.
* **Une confirmation répétée** (contrat 1.8, ANH-240) : si le 2xx de
  `training/start` se perd, Convex tient la séance active et le poll ne la
  propose plus ; la console garde l'offre restée sans réponse, pour cette
  séance seulement et 60 s au plus après le clic. Une nouvelle confirmation
  reçoit 200 tant que la machine n'a rien envoyé de la séance et que l'arrêt
  n'a pas été demandé, dans les 90 s qui suivent le départ daté par le serveur
  à la première confirmation, et la console arme une seule fois ; un refus du
  serveur la rend non confirmable. Face à un serveur `1.7`, la répétition
  reçoit 400 `session_not_pending` : la console n'arme pas, et l'offre est
  retirée au poll suivant.
* **Une séance de banc lestée lancée du site** (contrat 1.9, ANH-250) : le
  poll la porte avec `mode: "bench"`, sans passager ni programme ; Convex ne
  l'offre qu'à une console qui annonce 1.9 ou plus, et l'analyseur d'une
  console 1.8 l'écarterait sans rien armer. Un lancement sans `mode` (serveur
  1.8) est un lancement AUTO. La console exige la confirmation physique et
  l'attestation de banc, puis arme une séance manuelle de banc ; son départ
  peut être refusé `machine_busy` (une autre séance tient la machine). Son
  manifeste porte `ballast` : l'ordre de déploiement est Convex d'abord, puis
  l'image du Pi.
* **Le registre des incidents** (contrat 1.10, ANH-145) : la réponse du poll
  porte `incidents_open_high`, le nombre d'incidents de gravité haute de la
  machine ouverts ou analysés ; le pré-vol le lit (contrôle `incidents`,
  [4.2](#le-pré-vol-anh-142)). Seul un compte lu, entier et positif ou nul,
  change celui qui est tenu, et le dernier est gardé sur le disque,
  redémarrage compris (ANH-149). Le départ d'un programme lancé du site peut
  être refusé `incident_open` (409) : la console n'arme pas et n'envoie pas de
  fin. Face à un serveur `1.9`, le champ manque : une console qui n'a jamais lu
  de compte reste orange, une console qui en garde un non nul reste fermée aux
  départs avec une personne à bord, comme pour les interventions ci-dessous.
* **Le défaut variateur qui attend son intervention** (contrat 1.16,
  ANH-149) : la réponse du poll porte `drive_interventions_due`, le nombre
  de défauts variateur de la machine que la console ne réarme pas et qui
  attendent leur intervention au carnet de bord. Le départ d'un programme
  lancé du site peut être refusé `drive_intervention_required` (409) : la
  console n'arme pas et n'envoie pas de fin. Le pré-vol lit le compte
  (contrôle `drive_interventions`, [4.2](#le-pré-vol-anh-142)) et ferme
  tout départ avec une personne à bord tant qu'il n'est pas nul, plus
  strict que le serveur. Seul un compte lu, entier et positif ou nul, le
  change ; le dernier est gardé sur le disque, redémarrage compris. Face à
  un serveur `1.15`, le champ manque : une console qui n'a jamais lu de
  compte reste orange, et un tel départ est refusé `incident_open`.
  **Retour arrière du serveur sous 1.16** (ou sous 1.10 pour les incidents) :
  une console qui garde un compte non nul reste fermée aux départs avec une
  personne à bord, banc ouvert, jusqu'à ce que le serveur revienne et dise 0,
  ou qu'on retire son fichier sur place. Retirer un fichier seulement après
  qu'un admin Anheart a vérifié sur le site ce que le serveur ne peut plus
  dire : pour `drive_interventions_due.json`, que l'incident est clos et que
  l'intervention qui le nomme est au carnet de bord (la carte du carnet ne dit
  plus « Séances programmées fermées ») ; pour `incidents_open_high.json`,
  qu'aucun incident grave de la machine n'est ouvert ni analysé (page
  Incidents). Le noter au carnet :

  ```sh
  sudo systemctl stop anheart
  sudo rm /var/lib/anheart/data/drive_interventions_due.json   # ou incidents_open_high.json
  sudo systemctl start anheart
  ```

  Le contrôle repart orange, « non annoncees », comme une console qui n'a
  jamais lu de compte.
* **Un serveur qui refuse le contrat** (réponse 426, code
  `contract_unsupported`) : la console l'écrit dans son journal et affiche
  `serveur incompatible (contrat X vs Y)`, X étant sa version et Y les
  majeures que le serveur dit servir. Elle continue de fonctionner comme sans
  tableau de bord. La phrase reste courte quoi que le serveur envoie : chaque
  majeure n'est retenue qu'une fois, les quatre premières sont nommées et les
  autres comptées (`... vs 2, 3, 4, 5 et 596 autres`), 100 caractères au plus.
  C'est cette phrase qui va dans la liste d'événements, dans `events.jsonl`,
  dans le journal de la console et sous la pastille **Serveur**.
* **Un serveur d'une autre majeure** : chaque réponse de
  `/api/machine/training/poll` annonce `server_contract_version`. Si sa majeure
  n'est pas celle de la console, ou si la réponse n'annonce aucune version
  lisible, **rien n'est armé** : le lancement n'atteint jamais la boîte aux
  lettres. La console affiche `serveur incompatible (contrat X vs Y)` (Y vaut
  `inconnu` sans version lisible) et renvoie le lancement comme séance échouée,
  raison `refusee par la machine : serveur incompatible (contrat X vs Y)`.
* **Un arrêt traverse toutes les versions.** La route
  `/api/machine/training/status` répond quel que soit le contrat annoncé, et
  une réponse qui porte `stopRequested: true` ou `active: false` arrête la
  séance en cours quelle que soit la majeure qu'elle annonce, version absente
  ou illisible comprise : un arrêt a le même sens partout, ces deux champs ne
  peuvent provoquer qu'un arrêt ordinaire, et le refuser ne serait jamais le
  côté sûr. C'est **tout** ce qui est retenu d'une réponse d'une autre
  majeure : aucun autre champ n'est lu, et rien n'y peut lancer, reprendre ou
  réarmer quoi que ce soit.
* **Les refus du serveur** arrivent sous la forme
  `{error: <code stable>, message: <texte>}`. Le code est ce que le journal de
  la console porte, suivi du texte du serveur entre guillemets, sur une seule
  ligne et borné à 200 caractères
  (`session_not_found (HTTP 400): 'Session not found'`) ; un refus identique au
  précédent n'est pas réécrit. Quand ce texte est repris dans une autre phrase,
  le motif d'un arrêt par exemple, il tient sur une ligne de 160 caractères au
  plus.

L'affichage sur la console est un événement de type `dashboard`, sans nom
d'opérateur, dans la liste **Evenements** (voir
[console-locale.md](console-locale.md)). Ce n'est pas un événement `refused` :
la page lit un `refused` sans identifiant de demande comme une cible manuelle
que la machine a reprise et l'écrit dans la carte Mode MANUEL, ce que cette
nouvelle du lien n'est jamais. Il est
émis pour chaque lancement refusé, quand la phrase change, et sinon rappelé
toutes les 60 s tant que l'incompatibilité dure (`INCOMPATIBLE_REPEAT`) : la
liste n'est envoyée qu'aux écrans connectés à ce moment-là, et une page ouverte
plus tard doit l'apprendre aussi. Le journal, lui, ne l'écrit qu'au changement.

**L'état du lien, en permanence.** En plus de cet événement, la page porte la
pastille **Serveur**, sur toutes les pages : `joignable`, `injoignable`,
`incompatible`, `cle refusee`, `en erreur`, `en attente` ou `non configure`
([console-locale.md](console-locale.md#pastille-serveur--le-lien-avec-le-tableau-de-bord)).
`src/link_state.py` tient cet état à partir de ce que chaque échange du lien a
dit, et `/api/panel` le sert :

* le lien ne fait **aucune requête pour lui** : il note ce que disent le
  heartbeat, les lancements, l'envoi des séances et la question d'arrêt, qu'il
  fait de toute façon. La page le lit par la route qu'elle interroge déjà
  chaque seconde. Rien n'en est lu ni écrit dans le tic de commande ;
* l'état est ce qu'ont dit **en dernier les routes qui portent le heartbeat et
  la séance**, tant qu'elles le redisent. `joignable` demande une réponse dans
  la forme du tableau de bord qui prend ce qui a été envoyé : un succès, ou le
  refus d'une demande sous l'un de ses codes stables (ceux de
  `contracts/machine-api.json`, épinglés par `tests/test_contract.py`). Une
  clé refusée (401, 403) et un contrat refusé (426) sont affichés à la première
  réponse qui le dit ; la dernière chose dite l'emporte, donc un 426 après un
  401 se lit `incompatible` ;
* **ce qui n'est pas la réponse du tableau de bord ne prouve rien** : un
  silence, une erreur du serveur (5xx, 408, 425, 429), une requête retenue sur
  place par `PacedTransport` sans être envoyée, un 404 ou un 400 sans code
  stable, une page HTML. Rien de cela ne donne `joignable` ni n'efface un
  refus, et cela ne change l'affichage qu'après **25 s** sans rien de
  reconnaissable sur ces routes (`UNREACHABLE_AFTER`, deux heartbeats et
  demi) : une requête lente ou perdue ne fait pas clignoter la pastille. Le
  retour est immédiat ;
* la route `/api/machine/training/status`, qui répond sous n'importe quel
  contrat pour qu'un arrêt passe toujours, est à part : ses réponses gardent
  fraîche l'âge de la dernière réponse et ne changent rien d'autre. Elles ne
  prouvent ni le contrat ni que le tableau de bord prend quoi que ce soit, et
  ne remettent pas le délai à zéro. Une séance dont le heartbeat et les envois
  échouent pendant que cette route répond se lit `en erreur` au bout de 25 s,
  avec le motif ; sans elle, `injoignable` ou `en erreur` selon ce qui est
  revenu en dernier ;
* le motif affiché sous la pastille ne reprend, de ce que le serveur envoie,
  que le code HTTP, le code stable et les majeures servies, sur une ligne de
  160 caractères au plus. Quand une retenue sur place explique `en erreur`,
  le motif dit `requete retenue ici, non envoyee (rate_limited)` : ce n'est
  pas une réponse du serveur. Le motif d'un heartbeat suit la même règle :
  `heartbeat : HTTP 429 (rate_limited)` pour un refus du serveur,
  `heartbeat : requete retenue ici, non envoyee (rate_limited)` pour un
  heartbeat retenu sur place. La phrase du serveur reste dans le journal.

Pourquoi la version du contrat est une constante du code, et non lue dans le
fichier partagé à l'exécution : la console est déployée avec le seul dossier
`raspberry-pi/` (`scripts/pi/deploy.sh`, contexte de construction Docker), donc
`contracts/machine-api.json` n'est pas sur la machine. Les constantes de
`src/contract.py` sont épinglées à ce fichier par `tests/test_contract.py` : un
changement fait d'un seul côté échoue à la gate.

### Matrice de compatibilité

La matrice (version du Pi, majeure de contrat, version Convex minimale) est
tenue dans [convex.md](convex.md#matrice-de-compatibilité), une seule fois pour
les deux côtés.

Enregistrement et limites :

* Hors séance, l'incompatibilité est consignée dans `logbook/events.jsonl`
  ([15.9](#159-le-journal-hors-séance)). Pendant une séance, elle va dans son
  `events.jsonl`, comme événement `warning` dont le détail commence par
  `dashboard:` ([15.1](#151-où-et-quand)).
* Le contrat 1.3 a été vérifié contre Convex de développement avec une console
  en simulation, programmes désactivés : annonce du serveur reçue et état
  `joignable`. Cette recette ne vaut pas déploiement de production. Le contrat
  1.4 (limites de débit et de taille, ANH-166) n'a été vérifié que par les
  tests des deux côtés, contre aucun déploiement.
* La pastille **Serveur** dit l'état du lien, pas ce qu'il reste à envoyer :
  le nombre de séances que le tableau de bord n'a pas encore reçues entières
  n'est pas montré sur la page.
* Une incompatibilité que la console a lue dans une annonce du serveur
  (`/api/machine/training/poll`) n'est levée que par l'annonce suivante, et la
  console ne pose cette question qu'au repos avec `PROGRAMS_ENABLED=true` :
  pendant une séance, la pastille garde ce que la dernière annonce a dit.

Sous un 426, rien n'est acquitté et **rien n'est abandonné**
([8.3](#83-ce-que-chaque-réponse-fait-au-curseur)) : la séance en cours
continue d'être enregistrée sur le disque, son curseur ne bouge pas, et la
console redemande toutes les 15 s. Quand le serveur sert de nouveau la majeure
de la console (ou que la console, mise à jour et redémarrée, parle celle du
serveur), la séance est déclarée, envoyée entière et **close avec sa raison**.
D'ici là elle reste `active` côté Convex pour une séance lancée du site, et
inconnue de Convex pour une séance démarrée à la machine. Avec le Convex de
ce dépôt, la première passe `interrupted` (« interrompue, fin inconnue ») au
bout de 10 min, ses battements de cœur étant refusés eux aussi ; la question
de l'arrêt lui répond toujours `active: true`, et l'envoi la close avec sa
raison ([8.7](#87-limites)).

Le cas d'un changement de majeure **au milieu** d'une séance est rejoué sur la
console entière, en simulation, par
`tests/test_link_indicator.py::test_acceptance_a_dashboard_answers_426_in_the_middle_of_a_session` :
une séance déjà connue du tableau de bord, qui se met à répondre 426. La page
lit `incompatible` tant que cela dure, la séance continue puis se termine à la
console, rien n'atteint le tableau de bord et rien n'est abandonné ; quand la
majeure est de nouveau servie, la page lit `joignable`, chaque seconde de
l'enregistrement est sur le tableau de bord une seule fois, et la séance y est
close avec `operator_stop`. Le tableau de bord de ce test est un double en
mémoire, pas un déploiement Convex.

---

## 15. L'enregistrement de séance (boîte noire locale)

Pendant toute séance, manuelle ou programmée, banc ou personne à bord, la
console écrit l'enregistrement de la séance sur le disque du Pi, au fil de
l'eau, au format décrit dans [enregistrement.md](enregistrement.md). Le but :
qu'un arrêt brutal (processus tué, coupure de courant) laisse un
enregistrement lisible jusqu'aux dernières secondes, **sans que l'écriture
puisse jamais ralentir ni arrêter la boucle de contrôle**.

> **Ce qui a été vérifié, et ce qui ne l'a pas été.** Tout ce qui suit est
> couvert par les tests automatiques, sur la console en simulation
> (`tests/test_record_*.py`, `tests/test_exit_deadline.py`,
> `simulation/tests/test_record_console_parity.py`).
> Rien n'a été mesuré sur un vrai Pi ni sur une carte SD : les durées
> d'écriture réelles, l'usure de la carte, le nombre d'inodes de sa partition,
> la durée de fermeture d'un long enregistrement, le débit des trames du vrai
> variateur et le comportement à une vraie coupure de courant ne sont pas
> connus. Le test de coupure tue le processus (`SIGKILL`) ; il ne coupe pas
> l'alimentation. Le système de fichiers à court d'inodes et le disque qui ne
> répond plus sont simulés dans les tests, jamais provoqués sur un vrai disque.

### 15.1 Où, et quand

Un dossier par séance sous `RECORD_ROOT` (défaut `data/records/`, relatif à
`raspberry-pi/`), nommé par l'heure UTC du début et l'identifiant de la
séance : l'identifiant Convex pour un lancement distant, sinon une référence
locale aléatoire.

| Moment | Ce qui se passe |
|---|---|
| Démarrage de la console | le dossier racine est créé s'il manque, mis en mode 700, et son espace libre est mesuré, en octets et en inodes |
| Le runtime vient d'armer une séance | l'ouverture est mise en file avec la fenêtre de repos retenue ; l'origine est le dernier tic de repos avant la commande ; le fil crée le manifeste (`ended_at` et `end_reason` à `null`), avec l'état de confiance de l'horloge murale (`clocks.wall_trusted`, [12.4](#124-lhorloge-murale-et-le-journal-de-la-console)). Un état illisible donne `false` |
| Chaque tic (5 Hz) | une ligne de `ticks.csv` ; un événement à chaque changement de phase, de verdict ou de défaut variateur |
| Chaque appel au variateur | une ligne de `drive_frames.jsonl` : ce qui a été demandé, ce qui a été répondu, en combien de temps (15.2) |
| Chaque lot du BITalino | capture du lot brut, toutes voies, et de `t_received` dans le tap ; après sa résolution, le fil écrit `ecg_raw/NNNNNN.bin.gz`, avec `runtime_delivery` si une lecture a atteint le runtime |
| Chaque seconde | les indicateurs des capteurs dans `sensors.csv` |
| Entrée remise au runtime | commande de `src.record.commands.encode` sous `operator_action`, `remote_command` pour le tableau de bord, `verdict_ack` pour l'acquittement ; pings discrets et verdicts caméra compris ; les notifications de la surface passent sous `warning` avec le préfixe `console:`, les refus restent `refusal` et les nouvelles du lien restent `warning` avec `dashboard:` |
| La phase de la séance atteint `DONE` | événement `end`, puis manifeste final (`ended_at`, `end_reason`, observation finale) et `checksums.sha256` ; un lot encore en traitement peut différer cette clôture seule jusqu'au tic suivant (15.2) |
| Sortie de la console en cours de séance | même fermeture, **après** l'arrêt du variateur, avec le motif du runtime (`shutdown` si rien d'autre n'avait déjà mis fin à la séance) et le compte rendu de l'arrêt ; la sortie attend le fil du journal au plus 5 s, sans emprunter de fil à personne |
| Événement de la console sans séance enregistrée | une ligne du journal hors séance, `logbook/events.jsonl` (15.9) : départ demandé, départ refusé, acquittement, réarmement, nouvelle du lien avec le tableau de bord |

Le tableau de bord reçoit la même forme d'événement : `seq`, `t`, `kind`,
`detail`, `actor`. Il voit désormais les commandes canoniques de séance et
les notifications `console:` ; les refus gardent leur propre ligne. Les
pings discrets et événements `t < 0` restent dans le fichier déposé, hors
du flux d'événements. Aucun champ du contrat ne change. La télémétrie à 1 Hz
garde le tic à `t = 0`, dernier tic de repos. Le résumé Convex lit déjà
seulement `t > 0`, les changements
`verdict` et les avertissements `record_degraded:` : la fenêtre ne crée pas
de points ni de verdicts de séance dans ce résumé.

La fermeture suit la phase `DONE` et non l'état `FINISHED` du runtime, exprès.
Après un STOP ordinaire, c'est le même tic. Derrière un défaut variateur
verrouillé, le runtime reste `ENDING` jusqu'à ce qu'un opérateur réarme le
défaut, ce qui peut être le lendemain matin : la descente et la récupération
surveillée sont finies, et un enregistrement resté ouvert grossirait de cinq
lignes par seconde sans personne à bord. Conséquence : ce que l'opérateur fait
**après** la fermeture (acquitter, réarmer) n'est pas dans l'enregistrement de
la séance, qui ne change plus une fois fermé. C'est écrit dans le journal hors
séance (15.9), comme les départs refusés.

`end_reason` reprend le motif du runtime (`programme_complete`,
`operator_stop`, `emergency_stop`, `safety_verdict`, `tick_exception`,
`shutdown`). Deux valeurs viennent de l'enregistreur lui-même, quand un
enregistrement est fermé sans que le runtime ait mis fin à sa séance :
`interrupted` (une séance démarre alors que la précédente n'avait pas été vue
finir, ou la console ferme un enregistrement dont le runtime n'a pas donné de
motif) et `superseded` (le fil du journal reçoit l'ouverture d'un
enregistrement alors que le précédent n'a pas été fermé). Aucune des deux
n'est attendue en fonctionnement normal : les voir dans un manifeste signale
un défaut à examiner. Un enregistrement ainsi remplacé dit, avant d'être
clos, ce qui lui manque (la ligne `record_degraded:`, 15.3), comme un
enregistrement fermé par la boucle : il était clos sans rien en dire.

### 15.2 Aucune écriture dans la boucle

Au démarrage, `build_recorder` remet aussi au journal le document canonique
de la configuration appliquée, celui dont `stamp_for` calcule `config_hash`.
Le premier cycle du fil écrit
`RECORD_ROOT/config/<config_hash>.json`, une fois par empreinte : dossier
700, création du fichier en mode 600, au plus 65 536 octets
(`MAX_CONFIG_BYTES`). Une copie identique n'est pas réécrite ; une copie
différente au même nom n'est jamais remplacée. Cette opération ne passe par
aucun tic et aucun départ ne l'attend. Un refus disque, de taille ou de
collision devient un `warning replay_config:` dans chaque enregistrement,
sans bloquer la séance ; le rejeu refuse avec sa raison. Une faute interne
dans cette écriture ne remonte pas vers le contrôle.

Ce document contient les limites, la géométrie appliquée et les réglages de
la machine, dont `motor_backend` et, depuis ANH-92, `sto_source`, sans clé,
jeton, identité ou donnée de santé individuelle.
Il reste local : rétention, synchronisation, dépôt, export et journal hors
séance ignorent `config/`. Pour rejouer une console, récupérer séparément
le fichier et passer `--config`, ou préparer un fichier adjacent
`<dossier>.config.json` / `<archive sans .tar.gz>.config.json`. Le rejeu
vérifie ses octets contre `config_hash`, utilise ses limites et sa géométrie,
et signale les parties qui diffèrent des valeurs livrées par le dépôt.
Le contrat et le manifeste ne changent pas. Les garanties et les refus sont
détaillés dans [enregistrement.md](enregistrement.md#configuration-vérifiée-au-rejeu-ex-5).

Deux objets, deux fils :

- `SessionRecorder` (`src/record/session.py`) vit sur la boucle de la console.
  Il construit des valeurs figées et les remet à une file en mémoire. Il
  n'ouvre, n'écrit et ne vide aucun fichier.
- `Journal` (`src/record/journal.py`) possède la file et **un** fil,
  `record-journal`, seul à toucher le disque. Il vide la file toutes les
  0,2 s, écrit par le writer partagé, et appelle `fsync` **toutes les 2 s,
  jamais plus souvent** (plus une fois à l'ouverture et une à la fermeture
  d'un enregistrement).

Remettre une valeur à la file, c'est un ajout à une `deque` : pas de verrou,
pas d'appel système, pas d'attente. La file est bornée à 4096 valeurs et à
200 000 échantillons bruts en attente (environ une demi-minute de six voies) ;
au-delà, la valeur la plus récente est refusée et comptée.

**Les trames du variateur ne passent pas par cette file**, ni par la boucle.
Elles attendent dans une liste bornée à part (4096 observations,
`src/record/drive_tap.py`) que le fil du journal vient prendre à chaque cycle,
toutes les 0,2 s. Noter une observation, c'est un ajout à un bout d'une
`deque` ; le fil du journal prend par l'autre bout, une observation à la fois,
**sans prendre aucun verrou** : arrêté n'importe où, même au milieu de sa
prise, il ne tient rien dont un appel au variateur a besoin. Le seul verrou
est entre ceux qui notent (pour que la borne et le compte restent exacts si
deux d'entre eux notent en même temps), et le fil du journal n'y touche
jamais. Une première version prenait la liste sous un verrou partagé avec
celui qui note : `test_record_tick_isolation.py`, qui arrête le fil du journal
avant chacune de ses instructions et fait les appels d'un tic, l'a refusée
(l'appel au variateur attendait quand ce fil était arrêté dans sa prise). Le
même test fait à chaque arrêt l'appel d'un armement, `Journal.open`, celui
par lequel le tic dit son instant au journal, `Journal.dispatched`, et la
lecture du compte des refus que font le tic qui arme une séance et celui qui
la termine, `Journal.frames_refused` (plus bas) : eux non plus n'attendent ce
fil nulle part.

**Sur quoi cette prise sans verrou repose.** Trois choses, toutes les trois
nécessaires :

- dans CPython, `append`, `popleft` et `len` d'une `deque` sont chacun une
  opération indivisible, parce que l'interpréteur n'exécute qu'un fil à la
  fois (son verrou global, le GIL) : un ajout et un retrait faits en même
  temps par deux fils ne laissent jamais la liste à moitié modifiée ;
- un seul fil retire, le fil du journal : il lit combien d'observations
  attendent, puis en retire ce nombre une à une. Personne d'autre ne retirant,
  chacune est encore là quand il la prend ; ce qui est noté entre-temps attend
  le cycle suivant. Deux fils qui retireraient compteraient chacun sur la même
  observation ;
- ceux qui notent passent un par un, par leur verrou, pour que la borne et le
  compte des refus restent exacts.

C'est vérifié sur CPython 3.12 avec son verrou global, la version de l'image
du Pi (`python:3.12`), par les tests qui notent depuis plusieurs fils pendant
qu'un autre prend. **Ce n'est pas vérifié sur un interpréteur sans verrou
global** (la variante « free-threaded » de CPython) : aucun de ces tests n'y a
tourné, et la première des trois conditions y repose sur autre chose que ce
qui est décrit ici. Avant d'y faire tourner la console, relire ces deux listes
(`CallTap`, `ExchangeLog`) et y rejouer ces tests.

Selon le variateur branché :

- le pilote ATV320 rapporte lui-même ses échanges Modbus dans un journal
  d'échanges désormais borné (`ExchangeLog(clock, capacity)`), depuis ses
  propres fils de travail : rien n'est placé entre le runtime et le pilote.
  Par défaut, ce sont les **transactions de registre** (`modbus_read`,
  `modbus_write`) : ce qui a été demandé à quel registre, ce qui a été
  répondu, en combien de temps. Les appels du SDK Modbus (`modbus_send`,
  `modbus_receive_chunk`, avec leurs octets) ne sont gardés que si
  `RECORD_DRIVE_SDK_FRAMES=true` : voir plus bas ;
- un variateur qui ne rapporte rien (le simulateur) est enveloppé par une
  prise (`CallTap`) qui délègue chaque appel, rend la réponse telle quelle,
  puis note l'appel : les mêmes observations d'appel que la simulation
  (`open`, `close`, `command`, `speed`, `emergency_zero`, `read_status`,
  `read_failed`, `read_limits`), avec les mêmes registres. Jamais les deux à
  la fois. Un appel qui lève une exception au lieu de répondre est noté lui
  aussi, au moment où il lève, comme un appel échoué (`ok: false` ; une
  lecture d'état est alors `read_failed`), puis l'exception poursuit telle
  quelle : le dernier échange d'un tic qui a levé, celui qu'un lecteur
  cherche, est dans l'enregistrement. Une séance où aucun appel ne lève
  enregistre exactement ce qu'elle enregistrait.

Le pilote conserve aussi `modbus_connect` et `modbus_close`, sans registre
ni valeur, même avec `RECORD_DRIVE_SDK_FRAMES=false`. Un échec natif porte
`error` avec une cause fermée : absence de réponse, réponse d'exception et
son code, mauvaise fonction et son code, port non ouvert, réponse inutilisable
ou catégorie d'exception SDK. Aucun texte d'exception n'y entre. Ces lignes
restent sous la même borne et sont écrites par le même fil. Le reader refuse
une cause inconnue ou la famille d'erreur d'un autre type d'observation.

Le document de configuration d'un lien natif porte `native_drive`, avec
ses réglages série et son offset structurés, sans port ni numéro de série.
Le rejeu le vérifie par `config_hash`, reconstruit le vrai pilote ATV320
sur un maître de bande et ignore les fragments SDK diagnostiques. Les
réglages structurés sont obligatoires pour ce rejeu. Le manifeste ne change
pas ; l'empreinte d'une configuration simulée sans lien reste inchangée.
La preuve est une console en simulation avec le vrai pilote, pas un essai
sur le matériel ([enregistrement.md](enregistrement.md#observations-du-variateur)).

Au-delà de la borne, l'observation la plus récente est refusée et comptée ;
une observation impossible à construire est comptée de même, et ne remonte
jamais vers l'appelant : la réponse du variateur est rendue quoi qu'il arrive
à son observation. Si la liste elle-même ne peut pas être prise (une faute de
ce qui écoute le variateur), le cycle continue : les lignes, les événements et
les blocs bruts sont écrits, les trames de ce cycle sont perdues et comptées
comme une écriture manquée de l'enregistrement (`write_failed`,
`erreur d'ecriture (append : <faute>)`), et la faute est journalisée une fois.
Elle est comptée pour l'enregistrement ouvert à ce moment-là et, quand ce même
cycle en ouvre un, pour celui-là aussi : les trames de son armement étaient
parmi celles qui manquent.

**Chaque trame va à un seul enregistrement**, selon l'instant où elle a
commencé. Sa borne basse est désormais le premier tic de la fenêtre de repos
retenue, sa borne haute reste `Closing.until`, l'instant de fin lu après les
échanges du dernier tic. Les échanges de l'armement suivent normalement
l'origine : ils ont `t > 0`. La simulation garde son départ à `t = 0`.

La console conserve en mémoire les **12 dernières secondes de repos**
(`PRESTART_SECONDS`) : 8 s pour remplir le DSP, plus 4 s de marge pour les
lots de 0,2 s, le dernier tic de repos et une première remise décalée. Les
lignes `Row`, les commandes et les lots bruts attendent dans `SessionRecorder`
(`src/record/session.py`), au plus **512 valeurs et 100 000 échantillons**,
lot en traitement compris. Ce n'est pas une file disque : les valeurs
expirent normalement sans être écrites. Une console laissée au repos pendant
des heures ne garde donc pas des heures de données.

La fenêtre commence au plus tard des frontières suivantes :

- fin de l'enregistrement précédent, sans réutiliser ses lignes, lots ou trames ;
- premier tic de repos sans état verrouillé, après l'acquittement ou le
  réarmement qui a levé le verrou ;
- dernière tentative de départ remise au runtime puis refusée ;
- les 12 dernières secondes.

La console n'invente aucun verrou antérieur. Elle redit seulement une
attestation en vigueur au premier tic, sous l'alias opaque de son auteur lu
dans le superviseur, si cette attestation n'a pas été faite dans la fenêtre.
Les pings conservent l'instant passé à `note_presence`, une commande par
nouveau ping. Le départ réinitialise la présence : aucun ping ancien n'est
rajeuni. Le départ reprend les règles de la machine, sans tic différé.
Un clic E-STOP est deux entrées : `latch_estop` au verrou immédiat du
superviseur, puis `estop` à l'appel du runtime au pas suivant. Chacune garde
son instant non arrondi et l'alias de son auteur. Un verrou posé au repos
coupe la fenêtre jusqu'au premier tic sans verrou après son acquittement.

À l'ouverture, `t = 0` est le **dernier tic de repos avant la commande de
départ** ; la commande garde son propre instant, normalement au plus un tic
après. Le tic de son `control_step` vient après elle. Sans tic de repos
antérieur, l'origine est l'instant de la commande. Si les blocs retenus ne
couvrent pas au moins 8 s continues avant l'origine, l'événement `warning`
`replay_preamble:` le dit et le rejeu refuse pour cette raison. Cela n'ajoute
aucune porte de départ : la sécurité continue avec ses propres contrôles.

**Les trames restent au fil du journal**, dans son tampon existant, au plus
8192 observations, en plus des 4096 de la prise. La boucle lui publie la borne
de repos qu'il peut oublier, sans verrou ni attente. Il lit cette borne
avant la prise et la file, comme auparavant : une ouverture en cours ne perd
pas les premières trames de son armement. Il remet les trames à la fermeture,
avant une ouverture qui remplace une séance restée ouverte, puis en fin de
cycle. Ce qui attend encore un enregistrement reste borné.

L'expiration normale des données de repos n'est pas une perte. Quand le tampon
des lignes et lots refuse une nouvelle valeur, il la compte ; à l'ouverture,
ces refus deviennent `record_degraded: dropped=...`. Ce compte conservateur
porte sur les refus depuis la dernière ouverture, même si leur instant est
sorti depuis de la fenêtre. La remise de la fenêtre à la file disque peut
elle-même déborder : la file refuse et compte, sans bloquer le départ.

**`drive_frames_lost` : règle de comptage.** Les refus de la prise sont datés
par un intervalle entre deux prises, les trames lâchées par le journal par
l'intervalle de leurs instants observés. Chaque enregistrement dont la
fenêtre recouvre cet intervalle les compte : c'est un majorant, jamais un
nombre inférieur à ce qui lui manque. Un même intervalle de perte peut donc
être compté pour deux enregistrements, même si aucune trame conservée n'est
écrite deux fois. La console joint la fenêtre avec `Opening.refused=None` :
le compteur n'a pas été lu au début exact de cette fenêtre choisie après coup.
Sans fenêtre, la différence entre les deux compteurs de frontière réussis
reste exacte ; si celui du début est inconnu, la règle d'intervalle s'applique ;
si seule la fin manque, le dernier compteur lu par le fil donne un majorant
par différence. Les fautes de prise restent comptées comme écritures manquées.

**Lot ECG encore en traitement à la fin.** La phase `DONE` termine la séance
au même tic. Seule la clôture du dossier peut être différée en mémoire, au
plus jusqu'au tic suivant : le fil connaît déjà `Closing.until` et n'ajoute
aucun échange postérieur. Le lot résolu reçoit sa remise datée ; le lot
suivant résout un lot sans lecture. À la borne, avant tout autre départ ou à
la sortie avec l'ECG annulé, un lot encore non résolu est écrit sans remise,
avec `replay_incomplete: pending_ecg_delivery` : le rejeu refuse cette remise
inconnue. Ni la boucle ni le moteur n'attendent la clôture.

Ce que cela ajoute à un enregistrement, mesuré, dans **un** fichier ajouté en
fin, donc sans aucun inode de plus :

| Variateur | `RECORD_DRIVE_SDK_FRAMES` | Lignes | Taille par minute à 5 Hz |
|---|---|---|---|
| simulateur (console en simulation) | sans effet | 11,5 par seconde : les observations d'appel | 80 ko |
| pilote ATV320, liaison FTDI simulée | `false` (défaut) | 6 par tic : une écriture de consigne et une lecture d'état de cinq registres | 0,21 Mo |
| pilote ATV320, liaison FTDI simulée | `true` | 24 par tic : les mêmes six, plus pour chacune la demande envoyée et les fragments de sa réponse | 0,94 Mo |

**`RECORD_DRIVE_SDK_FRAMES` est un diagnostic de banc**, éteint par défaut.
Les transactions de registre disent ce que le variateur a répondu, ce qu'il
faut pour analyser un défaut ; les appels du SDK n'y ajoutent que les octets
du fil et leurs durées, utiles pour chercher une panne de la liaison série
elle-même (réponses fragmentées, délais, octets parasites). Allumé, il
multiplie les lignes par quatre et fait de `drive_frames.jsonl` sept fois le
reste d'un enregistrement de deux voies : à allumer le temps d'un essai, pas à
laisser sur une machine en service. Il ne retire ni ne change aucune ligne de
registre, et ses lignes ne prennent pas de place dans la liste bornée quand il
est éteint. Ces chiffres viennent d'une liaison simulée : le nombre de
fragments par réponse dépendra de la vraie liaison série, à mesurer sur le
banc avant de dimensionner le disque.

Ce que le fil du journal fait aussi, parce que ce sont des accès au disque :
mesurer l'espace libre toutes les 5 s (octets et inodes), écrire le journal
hors séance (15.9), et appliquer la rétention entre deux séances (15.5). La
porte de départ et l'état affiché ne font que lire sa dernière publication.
Pendant un cycle long (un retard à écrire sur une carte lente, la fermeture
d'un enregistrement, la rétention), il mesure et publie quand même, entre deux
fichiers, et il dit avant de commencer ce qu'il commence (`Activity` :
`closing`, `purging`) : voir 15.4.

Ce qu'un arrêt brutal peut faire perdre : ce qui n'avait pas encore été vidé
de la file (0,2 s au plus) si le processus est tué ; jusqu'à 2 s de plus si
l'alimentation tombe avec lui. Le reader relit le reste, signale l'absence de
checksums et, s'il y en a une, la dernière ligne ou le dernier bloc coupé.

### 15.3 Quand le disque refuse, se remplit ou se tait

**La séance et la sécurité continuent dans tous les cas.** Une erreur
d'écriture n'est jamais une exception dans la boucle : elle est comptée par le
fil du journal et lue par la boucle comme un état.

| Cause (`Cause`) | Quand | Message à l'opérateur (événement `recording`) |
|---|---|---|
| `write_failed` | le disque a refusé une écriture ou la création du dossier (plein, droits, E/S) | `enregistrement de seance degrade : disque plein (append). La seance et la securite continuent.` (ou `ecriture refusee, droits insuffisants`, ou `erreur d'ecriture`) |
| `queue_full` | la file bornée a refusé des valeurs, la liste bornée des trames du variateur a refusé des observations, ou le fil du journal a lâché faute de place des trames qui attendaient un enregistrement (15.2) | `enregistrement de seance degrade : file d'ecriture pleine, des mesures sont perdues. …` |
| `stalled` | des valeurs attendent et le fil n'en a consommé aucune depuis 5 s : le disque ne répond plus | `enregistrement de seance degrade : le disque ne repond plus (<n> elements en attente). …` |
| `storage_unavailable` | le dossier racine ne peut être ni créé, ni mis en 700, ni mesuré | `enregistrement de seance indisponible : dossier <chemin> inutilisable (creation, droits ou mesure de l'espace libre)` |

Le message est dit une fois par changement de cause, puis
`enregistrement de seance retabli` si la cause disparaît. Le même état part
dans le battement de cœur vers le tableau de bord, champ `recordDegraded`
(section 8). Dès que le disque accepte de nouveau une écriture, l'enregistrement
le dit lui-même par un événement `warning` :
`record_degraded: dropped=<n> failures=<n> last=<opération>:<erreur>`, avec
`drive_frames_lost=<n>` avant `last=` quand des trames du variateur manquent
(ce que ce nombre compte, exactement ou en majorant : 15.2). La ligne est
écrite quand ces comptes ont changé, au plus toutes les 2 s, et une dernière
fois avant que l'enregistrement soit clos, qu'il le soit par la boucle ou
parce qu'un autre le remplace (`superseded`).

Une ligne coupée par un disque plein est retirée du fichier (retour à la
dernière ligne complète) : l'enregistrement reste lisible et reprend si de la
place revient. Un bogue de l'enregistreur lui-même est traité de la même
façon : ses points d'entrée ne lèvent jamais, la faute est journalisée une
fois, l'enregistrement est déclaré dégradé
(`… erreur interne de l'enregistreur …`).

**`recordDegraded` parle d'un enregistrement, pas de la console.** Tous les
comptes derrière ce signal (écritures refusées, valeurs et trames perdues,
fautes de l'enregistreur lui-même) repartent de zéro à l'ouverture de
l'enregistrement suivant. Le signal reste donc vrai entre deux séances quand
le dernier enregistrement est incomplet, et redevient faux dès qu'une nouvelle
séance s'enregistre normalement, sans redémarrer la console. Avant, une faute
interne de l'enregistreur le laissait vrai jusqu'au redémarrage.

### 15.4 Départ refusé sous 500 Mo

Porte d'armement du runtime ([4.2](#42-portes-communes-à-tout-départ-_refuse_arming-_arm)),
pour toute séance : si le dernier espace libre mesuré sous le dossier
d'enregistrement est inférieur à 500 Mo (500 000 000 octets), le départ est
refusé et le variateur n'est pas touché :

`demarrage refuse : espace disque insuffisant pour l'enregistrement de seance : <n> Mo libres sous <dossier>, 500 Mo requis. Liberer de l'espace`

Un espace **illisible** refuse de la même façon
(`… enregistrement de seance impossible, espace libre illisible sous <dossier> …`) :
une séance que personne ne peut enregistrer ne part pas sur un chiffre que
personne n'a lu.

Ni sur un chiffre que personne n'a lu **récemment**. La porte ne mesure rien
elle-même, aucun appel au système de fichiers : elle lit la dernière mesure du
fil du journal et son âge. Cette mesure date de 5 s au plus tant que ce fil
tourne. S'il est bloqué sur un disque qui ne répond plus, son dernier chiffre
reste, aussi bon qu'il l'était : au-delà de **15 s** (`STORAGE_STALE_AFTER`,
trois mesures manquées), la porte refuse, quoi que dise ce chiffre :

`demarrage refuse : enregistrement de seance impossible, espace libre sous <dossier> mesure il y a <n> s : le disque ne repond plus`

Le refus se lève de lui-même à la mesure suivante.

**Un cycle long n'est pas un disque mort.** Fermer un enregistrement relit
chacun de ses fichiers pour les sommes de contrôle (18 000 pour une heure), et
la rétention supprime des dossiers entiers. Le fil du journal mesure donc le
disque et publie **entre deux fichiers** de tout ce qui dure : une fermeture
ou une purge longue sur un disque sain ne périme plus la mesure et ne refuse
plus aucun départ. Quand une seule étape dépasse quand même 15 s, la porte
refuse, et dit ce que ce fil avait annoncé commencer, au lieu d'affirmer que
le disque ne répond plus :

`demarrage refuse : enregistrement de seance impossible pour l'instant : la fermeture d'un enregistrement est en cours sous <dossier>, derniere mesure de l'espace libre il y a <n> s. Reessayer dans un instant`

(ou `la purge des enregistrements deposes est en cours`). La phrase
`le disque ne repond plus` reste celle d'une mesure périmée sans rien
d'annoncé : le fil est alors bloqué dans une écriture ordinaire. Mesuré sur le
poste de développement (SSD, cache chaud) : fermer un enregistrement d'une
heure, 18 007 fichiers et 8,8 Mo, prend 1,5 s. Sur une carte SD, cache froid,
ce temps n'est pas connu.

**Inodes.** Un enregistrement est fait de milliers de petits fichiers (un bloc
brut par lot d'acquisition, soit cinq par seconde), et un système de fichiers
peut manquer d'inodes avec des mégaoctets libres : toute écriture est alors
refusée. Le fil du journal mesure donc aussi les inodes libres, et la porte
refuse sous **36 016 inodes libres** (`MIN_FREE_INODES`) :

`demarrage refuse : plus assez de fichiers libres pour l'enregistrement de seance : <n> inodes libres sous <dossier>, 36016 requis (une seance cree des milliers de petits fichiers). Liberer de l'espace`

D'où vient ce seuil : une séance de la plus longue durée que la console mène
seule (l'heure d'une séance manuelle, `MANUAL_SESSION_LIMIT`) crée 18 000
blocs bruts et 8 autres entrées (son dossier, `ecg_raw/`, le manifeste, les
quatre flux, les sommes de contrôle), soit 18 008 inodes. La porte n'est
interrogée qu'une fois, à l'armement, et doit laisser la place de toute la
séance qu'elle arme : une fois ce nombre. Et autant encore pour ce qu'elle ne
connaît pas : un programme de plus d'une heure, la descente et la récupération
après l'heure, le journal hors séance, et le reste de ce qui partage le
système de fichiers (sur le Pi, le système lui-même). Un système de fichiers
qui ne compte pas ses inodes (il en annonce zéro au total) n'est pas refusé
pour cela. Le manque d'octets est dit avant le manque d'inodes.

Ordre de grandeur mesuré en simulation, deux voies : une séance de 10 minutes
fait 3 092 fichiers et 1,3 Mo de contenu, mais 13,5 Mo **occupés** sur un
système de fichiers à blocs de 4 ko, parce que chaque lot brut de 0,2 s est un
petit fichier. Soit environ 40 Mo et 9 000 fichiers pour 30 minutes, sans les
trames du variateur (15.2). Sur un ext4 créé par défaut (un inode pour 16 Kio,
valeur non vérifiée sur la carte du Pi), 500 Mo libres valent environ 30 000
inodes : c'est le seuil des inodes qui refuse le premier.

### 15.5 Rétention : rien n'est purgé sans dépôt confirmé

Un enregistrement n'est retiré du disque que si les trois conditions sont
réunies (`src/record/retention.py`) :

1. il porte un marqueur de dépôt confirmé, un fichier posé à côté de son
   dossier, `<nom du dossier>.deposit.json` (`schema_version`, `storage_id`,
   `confirmed_at` en UTC, `checksum`) ;
2. ce marqueur correspond au contenu présent sur le disque : son `checksum`
   est le SHA-256 du `checksums.sha256` de l'enregistrement au moment du
   dépôt. Un enregistrement encore ouvert, ou modifié depuis, n'est pas
   « celui qui a été déposé » ;
3. la confirmation date de plus de `RECORD_LOCAL_RETENTION_DAYS` jours (30 par
   défaut).

Tout doute garde l'enregistrement. La purge tourne sur le fil du journal, au
démarrage puis toutes les six heures, seulement entre deux séances, et ne
regarde que les dossiers d'enregistrement directement sous la racine.

Le curseur de synchronisation d'un enregistrement
(`<nom du dossier>.sync.json`, [8.1](#81-ce-qui-est-envoyé-vient-du-disque))
est lui aussi à côté du dossier. La purge le retire après suppression du dossier,
en même temps que son marqueur de dépôt. Un nettoyage refusé est retenté à la purge
suivante ; les curseurs des dossiers conservés et les écritures temporaires restent
intacts. La synchronisation nettoie aussi les curseurs orphelins au démarrage.
Un enregistrement absent pendant qu'il attendait d'être envoyé est laissé,
le journal le dit, et le suivant est envoyé. Elle tient au même endroit un fichier
`.sync-baseline.json` : la liste, faite une fois, des enregistrements qui
étaient là sans curseur avant elle. La purge ne le touche pas ; le supprimer
ne fait rien envoyer d'ancien (la liste est refaite de ce qui n'a pas de
curseur à ce moment-là).

Le dépôt Convex Storage (ANH-130) écrit ce marqueur après vérification de
l'inventaire distant et des empreintes de tous les fichiers. La rétention locale
reste subordonnée à cette confirmation et au délai configuré ; les décisions
d'hébergement et de conservation des données restent suivies séparément.

### 15.6 Export

`GET /api/records` liste les enregistrements, le plus récent d'abord ;
`GET /api/records/{nom}/archive` rend un dossier en `.tar.gz`. Les deux routes
sont derrière le jeton. Le bouton « Exporter l'enregistrement » de la page
Configuration télécharge le plus récent
([console-locale.md](console-locale.md#16-lenregistrement-de-séance-boîte-noire-locale)).

La liste et l'archive lisent le disque. Elles sont **refusées (409) tant
qu'une séance est en cours**, et hors séance elles ne passent **ni par la
boucle, ni par le groupe de fils par défaut de la boucle**. Ce groupe est
celui du traitement ECG, des capteurs et de la liaison BITalino : un dossier
d'enregistrement qui ne répond plus y prendrait un fil par requête, jusqu'à ce
que la fréquence cardiaque ne sorte plus et que le superviseur termine la
séance sur une fréquence périmée. Une séance arrêtée par le disque, ce que
l'enregistrement ne doit jamais faire. Les lectures d'enregistrements ont donc
leurs propres fils (`RecordIo`, `src/record/export.py`) :

- deux au plus à la fois, chacun un fil démon nommé `record-io` ;
- une lecture de plus est refusée tout de suite (503
  `lecture des enregistrements deja en cours : reessayer dans un instant`),
  jamais mise en attente : rien ne s'empile derrière un disque muet ;
- une requête attend le disque 5 s pour la liste, 120 s pour une archive,
  puis répond 504 `le disque des enregistrements ne repond pas`. Le fil
  qu'elle laisse garde sa place jusqu'à ce que le disque le rende, et rien
  d'autre : ni un fil du traitement ECG, ni la sortie du processus.

La sortie de la console n'emprunte aucun fil non plus : elle demande au fil du
journal de finir et regarde toutes les 50 ms, pendant 5 s au plus, s'il a
fini.

**Rien ne retient le processus une fois la console arrêtée.** Les fils
`record-io` et `record-journal` sont des démons, mais pas ceux du serveur web,
qui lisent et envoient ses fichiers (une archive, puis la suppression de son
fichier temporaire ; la page elle-même). Mesuré dans un processus à part
(`tests/test_exit_deadline.py`) : avec un de ces fils bloqué sur un disque qui
ne répond plus, le variateur est arrêté en 50 ms après le `SIGTERM`, puis le
processus ne sort pas (toujours là après 45 s, jusqu'à être tué ; sur le Pi,
systemd attendrait ses 90 s). Depuis, dès que la console a fini de s'arrêter
(le variateur d'abord, puis l'enregistrement), un fil démon donne 5 s au
processus pour sortir de lui-même (`EXIT_GRACE`), puis le dit
(`console exit forced … a thread did not come back`) et termine le processus
avec le code de sortie qu'il allait rendre. Une sortie ordinaire emporte ce
fil avec elle et rien n'est forcé. L'ordre ne change pas : cette échéance
n'est armée qu'après l'arrêt du variateur.

Seul un dossier d'enregistrement directement sous la racine peut être nommé.
Le nom reçu passe deux contrôles, chacun suffisant seul : il doit avoir la
forme d'un nom d'enregistrement, puis le chemin qu'il donne est normalisé,
refusé s'il n'est pas directement dans le dossier des enregistrements, et seul
ce chemin normalisé est utilisé (`locate`, `src/record/export.py`).
L'archive est un fichier temporaire à côté des enregistrements, supprimé après
l'envoi (ou dès qu'elle est prête, si sa requête n'attend plus) ; elle ne
porte ni le nom ni l'identifiant du compte sous lequel tourne la console.

### 15.7 Ce que l'enregistrement dit des personnes, et sa protection

- **Opérateur** : jamais le nom saisi. Le manifeste et les événements portent
  un alias, `op-` suivi de 16 chiffres hexadécimaux, dérivé du nom (le même
  nom donne le même alias sur toutes les séances). C'est un pseudonyme, pas un
  anonymat : qui a la liste des opérateurs peut le recalculer. Les noms saisis
  pendant la séance (y compris celui d'un opérateur du tableau de bord) et les
  adresses e-mail sont retirés du texte des événements (`[redacted]`), et ce
  texte est coupé à 500 caractères. Un motif tapé à la main reste du texte
  libre : ne pas y écrire le nom d'un passager.
- **Passager** : `subject_id` est l'identifiant Convex du passager (`userId`),
  un pseudonyme : celui que porte le lancement venu du tableau de bord, ou celui
  du passager choisi dans la liste pour un départ tapé à la console
  ([4.5](#45-le-passager--la-liste-du-tableau-de-bord-anh-84)). `null` pour une
  séance de banc, qui ne nomme personne. Ni le nom du passager ni le nom
  affiché du programme ne sont écrits.
- **Au repos** : le dossier racine est en mode 700, et tout ce que la console
  y crée est privé dès sa création : chaque dossier en 700 (le dossier d'une
  séance, `ecg_raw/`, `logbook/`), chaque fichier en 600 (manifeste, flux,
  blocs bruts, sommes de contrôle, marqueur de dépôt, curseur de
  synchronisation et liste `.sync-baseline.json` posés à côté, journal hors
  séance, archive temporaire d'un export). Le mode est donné à l'appel qui
  crée le fichier : il n'y a pas d'instant où il est lisible par d'autres, et
  le `umask` du processus ne peut que restreindre. Lancée à la main, la
  console crée le tout sous le compte qui la lance. **La console ne modifie
  pas les enregistrements déjà sur le disque** : elle ne les réécrit ni au
  démarrage ni plus tard (ce serait parcourir des milliers de fichiers de sa
  propre initiative). Ceux qu'une console plus ancienne avait écrits en
  755 / 644 sont refermés **par l'installation**, sur le Pi : chaque
  `sudo bash scripts/install.sh` (et `sudo bash scripts/harden.sh files`)
  retire au groupe et aux autres tout droit sur ce qui est sous
  `/var/lib/anheart`, sans lire ni écrire aucun contenu
  ([pi-image.md](pi-image.md#10-durcissement--ce-que-fait-scriptshardensh-et-la-check-list-de-limage)).
  Sur un poste de développement, ou pour un dossier racine placé ailleurs par
  `RECORD_ROOT`, cela reste un geste manuel, machine au repos :
  `chmod -R go= <dossier racine>`. **Il n'y a pas de chiffrement au
  repos** ([menaces.md](menaces.md), MEN-18). C'est la règle d'attente du
  ticket ; le choix entre chiffrement et purge après dépôt dépend de l'avis
  HDS / RGPD (ANH-172).
- **Sur un Pi installé, la console tourne sous le compte `anheart`**, sans
  privilèges ([pi-image.md](pi-image.md#sous-quel-compte)), et tout ce qu'elle
  crée lui appartient : le dossier racine `/var/lib/anheart/records`, chaque
  dossier de séance, ses fichiers, le journal hors séance, l'état des
  redémarrages. Le script d'entrée de l'image ferme en plus le masque de
  création (`umask 077`) : ce que la console crée sans donner de mode (les
  profils locaux, le verrou du câble) est privé aussi. Ce qu'une console
  antérieure avait écrit sous `root` est rendu au compte par l'installation.
  Le compte `anheart` ne peut pas ouvrir de session sur le Pi : pour lire un
  enregistrement, un technicien a deux moyens :
  1. **par la console**, machine au repos, sans compte sur le Pi : le bouton
     « Exporter l'enregistrement » de la page Configuration pour le plus
     récent, ou `GET /api/records` puis `GET /api/records/{nom}/archive` avec
     le jeton de la console pour un autre (15.6). C'est le moyen à préférer :
     l'archive garde les modes privés, et rien n'est changé sur le Pi ;
  2. **sur le Pi, avec `sudo`** : `sudo ls /var/lib/anheart/records`, puis
     lire ou copier le dossier voulu sous `root`. C'est le seul moyen pour le
     journal hors séance, qui n'a pas de route d'export :
     `sudo less /var/lib/anheart/records/logbook/events.jsonl`.

  Ne pas changer le propriétaire ni les modes des dossiers pour les lire : un
  enregistrement contient l'ECG brut de la séance, et la console, qui n'est
  plus `root`, ne pourrait plus écrire dans un dossier qui ne serait plus le
  sien. Une copie faite avec `sudo` appartient à `root` : la laisser hors de
  `/var/lib/anheart`.
- `config_hash` est un SHA-256 de la configuration appliquée (géométrie,
  plafonds, paliers cardiaques et autres limites de sécurité, limites de
  mouvement, âge minimum, empreinte et verdict du fichier médical, sources,
  et, depuis ANH-141, la révision du tableau de bord appliquée :
  `machine_config` avec `revision` et `config_hash`, absent sur un `.env`) ;
  ni la clé machine ni le jeton de la console n'y entrent.
- `medical_parameters_version` est la version du fichier médical signé
  (`0.1.0` aujourd'hui) ; quand sa signature ne se vérifie pas,
  `unsigned-sha256:` suivi de l'empreinte du fichier, et l'enregistrement
  s'ouvre sur un événement `warning` qui dit le mode banc
  ([12.6](#126-les-paramètres-médicaux-signés-anh-139)).

### 15.8 Ce qui n'est pas enregistré aujourd'hui

- Les échanges, lignes et lots de repos qui sont sortis de la fenêtre
  bornée, ceux d'un enregistrement précédent, ceux d'avant le dernier verrou
  levé ou le dernier départ parvenu au runtime puis refusé (15.2). Les
  demandes et refus hors séance restent aussi dans le journal local (15.9).
- Les trames du variateur lâchées faute de place : celles que la prise refuse
  quand le fil du journal ne vient plus (4096 en attente), et celles que ce
  fil lâche lui-même au-delà de 8192 en attente d'un enregistrement. Elles
  sont comptées, et l'enregistrement le dit (15.2).
- **Ce que `drive_frames_lost` ne dit pas exactement.** Avec la fenêtre de
  repos, les pertes sont des majorants par recouvrement d'intervalles (15.2).
  Sans fenêtre, ce que la prise a refusé est compté exactement quand les deux
  lectures de frontière réussissent (15.2). Deux
  comptes restent des majorants, comptés pour chaque séance dont l'intervalle
  les recouvre et non partagés entre elles : les trames que le fil du journal
  lâche lui-même au-delà de 8192 ; et tout ce que la prise a refusé quand son
  compte n'a pas pu être lu au début de l'armement. Si seul le compte de fin
  manque, un troisième majorant utilise la différence entre le dernier
  compte lu par le fil et le compte d'armement : des refus au repos après la
  séance peuvent y être inclus, sans recouvrement d'intervalles. Une faute de
  lecture est journalisée ; ni le départ ni l'arrêt ne sont retenus. Le compte exact
  sépare les refus par l'ordre dans lequel la boucle les fait : si un échange
  était un jour fait par un autre fil que la boucle à l'instant même où une
  séance commence ou finit, il pourrait être compté du mauvais côté, à une
  trame près.
- Une exception du runtime hors des échanges du pilote : la capture native
  garde les échecs du maître, mais ne transforme pas une exception du tic
  d'origine en une entrée rejouable.
- La géométrie détaillée (`geometry: null`), la vérité physiologique
  (`hr_true` vide), la présence de couple (`energised: null`).
- Les contrôles pré-vol (`preflight: null`), et l'écart mesuré de l'horloge
  murale (`clocks.ntp_offset_s: null` ; `clocks.wall_trusted`, lui, est écrit).
- Hors séance, les changements d'état que personne n'a demandés (un verdict
  ou un défaut variateur qui apparaît ou disparaît console au repos) : le
  journal hors séance (15.9) ne garde que les événements de la console.

### 15.9 Le journal hors séance

Un enregistrement fermé ne change plus : ses sommes de contrôle indexent
chaque fichier, un dépôt y est lié, et le reader signale toute modification.
Ce qui se passe à la console **sans séance enregistrée** ne modifie pas le
dossier déjà fermé. La fenêtre de repos peut le joindre au prochain dossier
(15.2). Il reste aussi une
ligne de `<dossier racine>/logbook/events.jsonl` (`src/record/logbook.py`) :

```json
{"at":"2026-10-08T10:11:12.345Z","monotonic":1234.5,"kind":"refusal","detail":"refused: demarrage refuse : ...","actor":"op-0123456789abcdef"}
```

| Événement de la console | `kind` | `detail` |
|---|---|---|
| départ demandé à la surface | `warning` | `console: start_requested`, sans ses mots : ils nomment un programme par son identifiant ; la commande rejouable est capturée quand la boucle la remet au runtime |
| départ, consigne ou réarmement refusé | `refusal` | `refused: ` puis la phrase montrée à l'opérateur, sans l'identifiant du programme ni l'âge du passager qu'elle cite (`[redacted]`) |
| départ, consigne ou réarmement qu'un STOP a déplacé avant que la boucle le prenne | `refusal` | `cancelled: un STOP est arrive avant que la machine prenne cette demande, rien n'a ete fait` |
| demande prise par la boucle (événement `taken` de la console) | aucune ligne | ce qu'elle a produit se lit dans les tics ; l'identifiant d'une demande n'est écrit nulle part |
| résultat d'acquittement | `warning` | `console: acknowledged: …` |
| réarmement du défaut variateur demandé à la surface | `warning` | `console: fault_reset_requested: reset defaut` |
| notification d'attestation, de confirmation distante, E-STOP, fin demandée | `warning`, avec l'alias du confirmateur en `actor` pour attestation et confirmation | `console: …`, comme dans un enregistrement ; la commande effective (`confirm_estop_wiring`, `confirm_remote_launch`, départ, `acknowledge…`) reste écrite une fois sous son kind d'entrée |
| nouvelle du lien avec le tableau de bord | `warning` | `dashboard: …` |
| démarrage de la console après un arrêt non propre | `warning` | `unclean_stop: demarrage apres arret non propre`, suivi de ` : enregistrement de seance <nom> non clos` quand le dernier enregistrement est resté ouvert ([3.6](#36-sous-systemd--signe-de-vie-redémarrage-hors-service)) |
| démarrage de la console hors service | `warning` | `out_of_service: console hors service : …`, la phrase montrée à l'opérateur |
| console remise en service | `operator_action`, sous l'alias de l'opérateur | `service_restored: console remise en service` |

**Ce que ce journal peut contenir, et ce qu'on en fait.** Il n'a ni ECG, ni
identifiant de passager, ni nom. Il garde, avec leur heure : l'alias de
l'opérateur de chaque geste (le même pseudonyme stable que dans un
enregistrement, 15.7) ; le nom des verdicts acquittés ; le texte de
l'attestation ; un motif tapé à la main pour une fin ou un E-STOP ; les
nouvelles du lien avec le tableau de bord ; et la phrase de chaque refus. De
cette phrase, l'identifiant du programme et les mots qui donnent l'âge du
passager (`passager de 9 ans`) sont retirés avant l'écriture : l'opérateur les
voit à l'écran, le disque ne les reçoit pas. Elle peut encore citer le détail
d'un verdict resté en vigueur, et donc, pour un verdict cardiaque, une
fréquence cardiaque de la séance précédente. Ce journal est borné à 2 Mo (deux
fichiers de 1 Mo, les lignes les plus anciennes disparaissent d'elles-mêmes),
la rétention ne le purge jamais, il n'est pas chiffré, et **il n'est pas
exporté** : ni la liste, ni l'archive, ni le bouton de la console ne le
donnent. Il se lit sur le disque, sous `root` sur un Pi installé (15.7), et se
traite comme les enregistrements.

`kind`, `detail` et `actor` suivent les règles d'un événement d'enregistrement
(15.7) : l'opérateur est un alias, jamais un nom ; les noms saisis, les
adresses e-mail, l'identifiant du programme demandé et l'âge du passager sont
retirés du texte (`[redacted]`). Il n'y a pas de séance, donc pas d'axe de temps de séance :
`at` est l'heure UTC, `monotonic` l'horloge de la console en secondes, qui
ordonne les lignes d'un même lancement de la console à travers un saut de
l'heure. Pendant une séance, ces mêmes événements vont dans l'enregistrement
de la séance, et pas ici.

- **Écrit hors de la boucle**, comme le reste : la boucle remet la ligne à la
  file du journal (`Journal.log`), bornée par la même limite de 4096 valeurs ;
  une ligne refusée faute de place est comptée avec les valeurs perdues
  (`queue_full`), et le journal l'écrit avant sa ligne suivante
  (`logbook: dropped=<n>`). `fsync` toutes les 2 s au plus, seulement s'il y a
  eu une ligne.
- **Borné sur le disque** : quand la ligne suivante ferait passer
  `events.jsonl` au-delà de 1 Mo, il devient `events.1.jsonl` (qui remplace le
  précédent) et un nouveau fichier commence. Deux fichiers, 1 Mo chacun au
  plus, les lignes les plus récentes toujours gardées. La rétention (15.5) n'y
  touche pas.
- **Pas un enregistrement** : le nom `logbook` n'a ni la forme d'un dossier
  d'enregistrement, ni celle d'un marqueur posé à côté d'un dossier
  (`<dossier>.deposit.json`), ni celle d'un curseur de synchronisation
  (`<dossier>.sync.json`). La liste, l'export et la purge ne le voient pas, et
  la synchronisation avec le tableau de bord non plus : elle ne le liste pas,
  ne l'ouvre pas et n'en envoie rien
  ([8.1](#81-ce-qui-est-envoyé-vient-du-disque)).
  Il n'a pas de route d'export : il se lit sur le disque.

Le même dossier racine porte un autre fichier qui n'est pas un enregistrement :
`service-state.json`, ce que la console garde de ses redémarrages
([3.6](#36-sous-systemd--signe-de-vie-redémarrage-hors-service)). Il est privé
(mode 600), écrit de façon atomique, ne contient ni nom ni mesure (des
instants de démarrage, un état, le nom d'un dossier d'enregistrement), et ni
la liste, ni l'export, ni la purge, ni la synchronisation ne le voient.
