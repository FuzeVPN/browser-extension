# Architecture de la base commune

La version 1.1.20 possède un seul contrôleur (`src/core/background/state-machine.ts`),
un seul modèle d'état, une interface popup et assistance partagée, ainsi que soixante-dix
catalogues dans `assets/_locales`. Le projet contient toutes les sources et ressources
nécessaires aux trois constructions.

## Organisation du contrôleur

Le popup et la page de diagnostic communiquent avec le worker par messages (`runtime.sendMessage`).
Le worker importe [`state-machine.ts`](../src/core/background/state-machine.ts).
Cette façade expose les commandes et les lectures publiques du contrôleur. Le répertoire
[`controller/`](../src/core/background/controller) contient les domaines qui les réalisent.

| Parcours                            | Modules à lire dans l’ordre                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Initialisation et reprise           | `initialization`, `startup`, `startup-stop`, `startup-session`, `startup-recovery`                                                    |
| Compte et catalogue                 | `sign-in`, `credentials`, `account`, `catalogue`, `account-cache`, `account-removal`                                                  |
| Choix du lieu et connexion          | `location-selection`, `selection-commit`, `connection-entry`, `connection`, `location-change`, `retained-session`                     |
| Appareils et création de session    | `devices`, `device-identity`, `session-creation`, `session-tracking`, `creation-tracking`, `creation-recovery`, `creation-settlement` |
| Protection et exclusions            | `preferences`, `exclusions`, `exclusion-guard`, `guard`, `authorization`                                                              |
| Contrôle du proxy                   | `proxy-events`, `proxy-control`, `session-refusal`                                                                                    |
| Horloges, alarmes et renouvellement | `clock`, `alarms`, `alarm-recovery`, `renewal`, `retry`                                                                               |
| Échec et reprise d’une opération    | `operation-recovery`, `failures`, `failure-policy`                                                                                    |
| Arrêt et révocation                 | `stop-commands`, `stop-order`, `disconnect`, `logout`, `cleanup`                                                                      |
| État, commandes et diagnostics      | `operations`, `persistence`, `snapshot`, `diagnostics`                                                                                |

Chaque domaine exporte des fonctions qui reçoivent le contrôleur comme `this`, du type
`Context` de `context.ts`. Un domaine peut être testé avec ses seules dépendances,
comme dans [les tests de composition](../tests/common/controller-composition.test.ts).
Les domaines partagent les types de `contracts.ts` et les fonctions sans état
de `support.ts`. À l’exécution, ils ne s’importent pas les uns les autres.

`actions.ts` réexporte les méthodes de chaque domaine. Deux exports homonymes
provoquent une erreur TypeScript. `state.ts` les installe une seule fois sur le
prototype avec les mêmes attributs qu’une méthode de classe. Chaque instance
conserve ses propres champs et sa propre file de mutations. Le module `operations`
sérialise les mutations avec `withStateMutation` et suit les réparations en cours
avec `beforeStartupRepair`. La façade assemble les types des actions et de l’instance, en
conservant le type de retour générique des deux opérations de verrouillage.
Un appel entre domaines passe par le même récepteur, sans promesse intermédiaire.

Le [test des dépendances](../tests/common/module-dependencies.test.ts) vérifie que
les imports de tout `src`, types inclus, restent acycliques pour chaque résolution
de `@platform`. Il relève aussi chaque accès d’un domaine au contrôleur, qui n’est
reçu que sous le nom `this`, `context` ou `controller` : un alias ou une
déstructuration simple est refusé, car il cacherait une dépendance. Il ne reconnaît pas
toutes les formes détournées et ne compte ni les champs ni les services utilisés. Il compte une dépendance par
paire orientée de fichiers distincts, même si plusieurs méthodes sont demandées.
Le plafond est de 15 cibles par fichier et de 381 dépendances directes pour
les 49 domaines et `state.ts`. Les appels récursifs pendant la restauration
restent dans `initialization`.

La réautorisation d’une session conservée et la programmation de son renouvellement
se trouvent dans `authorization`. Les changements de confidentialité arrivent
dans `proxy-events`. Le module `cleanup` regroupe les révocations et la reprise
des nettoyages différés.

Une échéance de reconnexion peut déclencher une nouvelle commande. Le domaine
`operations` enregistre l’alarme persistante et demande à `scheduleResume` un
minuteur court si le worker est encore actif. Dans `state.ts`, le rappel relit
l’échéance, le droit de réessayer et l’activité de cette instance avant d’appeler
`retryConnection`. Il ne conserve aucune référence à une commande antérieure.

Pour ajouter une opération interne, exporter la fonction dans son domaine. Une nouvelle commande
destinée au worker doit aussi figurer dans `PublicApi`. Les utilitaires locaux
restent privés au module pour ne pas devenir des méthodes du contrôleur.

### Où placer une décision

- `location-selection` reçoit les commandes de connexion et de changement de lieu.
  `connection-entry` vérifie si une connexion peut commencer. `connection` crée la session
  et `location-change` orchestre le remplacement d’une session active.
- `startup-stop.resumeStartup` traite les ordres d’arrêt qui ont survécu au worker.
  `startup-session` prend ensuite en charge la rotation du compte et la reprise de la route.
- `clock` calcule les échéances et programme les délais de session. `alarms` reçoit
  les réveils et réarme une session après relecture de son état.
- `preferences` réagit aux changements de permissions. `guard` vérifie si la suspension
  peut être levée. L’appelant de `authorizeSession` doit déjà détenir le verrou de mutation.

Les décisions synchrones restent dans des fonctions locales. Extraire une étape
asynchrone nécessite de conserver les points d’attente, en particulier dans les
sections sous verrou. ESLint limite la complexité cyclomatique à 20 dans tout
le TypeScript de production, rappels compris. La limite de 100 lignes par
fonction exclut les commentaires et les lignes vides.

## Démarrage du contrôleur

`initialize` partage une tentative entre les commandes en attente. `doInitialize`
pilote les étapes suivantes. Chaque reprise dispose de son propre `StartupAttempt`,
y compris lorsqu’un disque répond après l’échéance précédente.

1. Vérifier si l’autorisation en place peut être conservée. Lire les données
   persistantes et l’ordre d’arrêt avant d’envisager une reconnexion.
2. Restaurer l’intention de protection, les exclusions et leur propriétaire.
   Une lecture impossible ne vaut jamais un compte vide.
3. Lire ensemble l’identifiant d’appareil destiné à l’affichage et le catalogue
   en cache. Ces lectures indépendantes ont chacune leur délai. La validation
   de l’appareil nécessaire à une connexion reste séparée.
4. Vérifier la protection native puis reprendre les sessions et le registre
   des révocations. Finir en priorité toute demande d’arrêt en attente.
5. Reprendre la session, préparer une reconnexion ou libérer la protection.
   `resumeStartup` indique si une actualisation distante doit suivre. Seule
   `doInitialize` lance cette lecture en fin de tentative, sans attendre sa réponse.
   Le premier rafraîchissement du popup peut ainsi partager une lecture en cours.

La connexion et le changement de lieu passent par `commitCreatedSession` sous
le même verrou. Les opérations de stockage, de contrôle du proxy et
d’autorisation sont ordonnées. Les vérifications de validité entre les attentes
permettent à un arrêt ou à une commande plus récente de prendre la main.
Les révocations de l’ancien lieu partent après la sortie du verrou.

## Contexte des commandes du popup

Chaque état publié expose un `accountContext` opaque. Il change avec le worker,
le titulaire ou la génération de connexion au compte, même si le premier titulaire
revient. Le popup reprend le contexte affiché au moment du clic pour les commandes
énumérées par `requiresAccountContext` dans `src/core/shared/messages.ts`. Elles
couvrent la fermeture de session, les modifications des appareils et du bloqueur,
le renvoi du courriel, les favoris, le choix du lieu et la connexion au VPN.

Le worker refuse un contexte absent ou périmé avant d’effacer un historique, de
modifier les préférences ou de remplacer une opération. Il renvoie `superseded`
avec l’état actualisé. Le popup ne rejoue pas le clic sur le compte suivant.
Quand le refus vient d’un worker qui a remplacé celui de la vue, la commande n’a pas
commencé : le popup la renvoie une seule fois si le même compte reste affiché et si
aucune commande plus récente n’y répond. Sinon, il annonce qu’elle n’a pas abouti.
Une réponse perdue n’est jamais suivie d’un renvoi. L’arrêt explicite du VPN reste
disponible sans contexte.

La fermeture de session fait exception quand le compte de la vue vient de prendre fin,
refusé par le serveur ou arrivé à échéance. Tant que personne n’est connecté ni en train
de se connecter, il n’y a pas d’autre compte à fermer par erreur : la commande est menée
à son terme, et la protection encore demandée est retirée avec le blocage.

Pendant la déconnexion du compte, le premier état de fermeture peut encore porter
le profil sortant. Le popup évite alors de relire son réglage de blocage publicitaire.
Un simple arrêt du VPN conserve le compte et permet cette lecture. Les arrêts
simultanés partagent le résultat du nettoyage local. Un refus de profil tardif
ne peut plus remplacer cet arrêt par une reprise de la protection.

La page Diagnostic envoie `workerId` et `accountEpoch` de la vue confirmée pour
`diagnostics_run`. Un changement de service ou de titulaire impose de relire
l’état avant une nouvelle collecte. Seul l’arrêt de l’envoi automatique est renvoyé, une
fois, quand un worker qui a remplacé celui de la vue l’a refusé. Si les brouillons sont momentanément
indisponibles, la page conserve la cible de l’action. Une suppression refusée
ne doit jamais sélectionner le brouillon voisin à la place du rapport concerné.

## Lieux et préférences

Le catalogue, les commandes, les favoris, les lieux récents et les sélections
enregistrées partagent le prédicat `isLocationId`. Un identifiant opaque non
vide, comportant au moins un caractère autre qu’un blanc, peut atteindre 256
unités UTF-16. Sa valeur ne subit ni découpe ni normalisation. Un lieu dépassant
la limite est ignoré lors du décodage du catalogue.

Quand le catalogue est vide et que sa lecture n’est pas confirmée, la fenêtre
ne propose pas de retirer les favoris dont elle ignore le nom. Une réponse
valide vide permet de gérer les favoris devenus indisponibles. La recherche
indexe le libellé distinguant les serveurs homonymes en plus des champs bruts.

## Frontière entre le cœur et les navigateurs

Les contrats sous `src/platform/contracts` exposent les promesses de stockage,
alarmes, identité Web, messagerie, proxy, authentification du proxy, protections et
informations du navigateur. Les appels natifs `chrome.*` et `browser.*` sont réservés
aux adaptateurs et aux tests. ESLint et les audits vérifient cette séparation.
Ce dossier contient aussi le code sans appel natif que les deux adaptateurs partagent :
`safety-rules.ts` construit et compare les règles réseau. Leurs identifiants et leurs
priorités ne changent pas, car les règles installées survivent aux mises à jour.
`proxy-endpoints.ts` garde l’historique des proxys utilisés et valide les exclusions.

Vite résout `@platform/*` vers `chromium` ou `firefox`. Il ne détecte pas le navigateur
pour choisir le code métier à l'exécution. Chrome et Edge utilisent le même adaptateur,
les mêmes entrées et les mêmes ressources ; seules leurs clés de manifeste diffèrent.
Leur identité produit réelle, pour les appareils et diagnostics, est lue par l'adaptateur.

Le moteur PKCE reste commun. Le lancement natif et le domaine de callback autorisé sont
propres à chaque plateforme. Un retour expiré, annulé ou remplacé ne crée aucune session.
Le popup peut abandonner la tentative dès la préparation de la langue ou pendant
l’attente de la fenêtre de connexion (message `cancel_web_login`). Si l’annulation
précède la déconnexion demandée pour ouvrir la fenêtre, la protection reste en place.
Un retour tardif de la fenêtre est ignoré sans échanger son code. Dès la réception
d’un code valide, le contrôleur publie `webLoginFinalizing` et maintient
`webLoginPending` jusqu’à la fin de la connexion. Le popup, même rouvert, indique
alors la progression sans proposer d’annulation.

L’API de connexion ne fournit aucune commande pour fermer ou retrouver sa fenêtre.
En cas d’abandon sur Chromium, l’extension referme elle-même la fenêtre qu’elle a ouverte.
Si elle reste ouverte, le navigateur peut refuser d’ouvrir celle de la tentative
suivante à côté d’elle. L'onglet est reconnu
par l'adresse ouverte et par son `state`, tiré au hasard pour cette seule tentative. Seuls
les onglets créés pendant la tentative sont regardés, leur adresse n'est que comparée, et
aucune permission n'est ajoutée. C'est la seule exception, avec la lecture d'un onglet pour
l'authentification du proxy, à l'interdiction de l'API des onglets : les audits la limitent
à écouter les créations, relire un onglet et en fermer un. Firefox ne montre pas l'adresse de l'onglet de sa fenêtre d'identité : faute de
pouvoir la reconnaître avec certitude, l'extension la laisse ouverte, comme avant.
Le formulaire public de connexion par mot de passe n'existe plus ; le message accepté
est `web_login`. L'origine réelle de l'extension et l'identité de l'émetteur sont contrôlées.

## Protections conservées

Firefox configure un PAC embarqué sans identifiants et inspecte le proxy effectivement
sélectionné avant une requête protégée. Son adaptateur enregistre la garde avant
l'initialisation asynchrone. Les permissions d'hôtes et de navigation privée conditionnent
la connexion. Le consentement Mozilla des diagnostics reste indépendant de celui de
l'interface. Chromium conserve son proxy fixe, ses règles DNR et la restriction du stockage
aux contextes de confiance. Les deux plateformes conservent les transactions d'exclusion,
le coupe-circuit, WebRTC, le renouvellement et la restauration.

La politique de sécurité de `manifests/common.json` s'applique aux pages de l'extension et
au worker. Leurs scripts ne peuvent envoyer de requêtes qu'à l'API et aux deux services qui
donnent l'adresse IP. Les images et les cadres n'y sont pas limités, et aucun ne vient d'ailleurs.
Toute nouvelle destination s'ajoute à `connect-src` : sans cela, le navigateur la refuse et
l'échec ressemble à une panne de réseau.

On Chromium too, connecting and changing the exclusions require access to every site
(`<all_urls>`): without it, the browser no longer asks the extension for the proxy
credentials. The blocking route itself only requires control of the proxy, so it stays in
place when that access is withdrawn.

The adapters wait for each read of a native setting, rule or permission during
`NATIVE_READ_PATIENCE_MS`, then for one more `STARTUP_PREFLIGHT_TIMEOUT_MS`: a busy browser
takes seconds to answer, which refuses nothing. The read is made once more meanwhile, in case
its answer was lost. Two successive calls, such as the access to private windows and then a
setting on Chromium, each have their own wait. An explicit stop gives up the read in progress after
`STARTUP_PREFLIGHT_TIMEOUT_MS`. It waits as long for the first of its own reads which is not
answered, then `SILENT_READ_TIMEOUT_MS` for each of the next ones, and is not undone by a
removal which the browser accepted without confirming it. A read which is given up is a local
fault, not a refusal of the guard: what it leaves unverified is blocked, and one of the
limited retries is scheduled, also for a start-up or a change of the exclusions.

Changes of the settings and rules are always waited for. The alarms, their check and the
secondary writes (the list of endpoints, the stored session and its purge) are not waited for
after `SECONDARY_CALL_TIMEOUT_MS`, which does not cancel them. An alarm or an erasure which is
not confirmed by then was accepted, not refused: the date of a retry stands, a connection or a
stop succeeds, and the alarm is set once more without being waited for. The reads which answer
a proxy challenge follow the longer deadline of its handler.

A change of the proxy settings reaches the controller with the level of control its event
gives, even if they cannot be read. When it says that another holds the proxy, the kill switch
withdraws the allowance before the configuration is read, and gives it back if that event was
out of date. A change of permissions or a stop received meanwhile keeps it withdrawn.

Au réveil du worker, une autorisation de trafic encore valide peut être conservée
pour éviter une interruption des requêtes en cours. Au premier démarrage d’un
worker, le contrôleur lit d’abord le compte, la session, les exclusions enregistrées,
la configuration du proxy et les règles, sans rien écrire. La session doit être
valide et `verifyAllowance` doit retrouver exactement les règles établies par
`block()` puis `allow()`. La restauration confirme alors l’état en une seule
publication, sans réécrire les règles. Firefox vérifie aussi le coupe-circuit,
l’ouverture de la garde active et la désactivation des connexions spéculatives.

Au premier écart, le contrôleur ferme la garde avant de poursuivre. C’est aussi
le cas pour toute restauration ultérieure au sein du même worker.

Le contrôle initial partage une échéance de `STARTUP_PREFLIGHT_TIMEOUT_MS` entre
ses lectures. Après expiration, une réponse tardive ne peut plus poursuivre ce
contrôle ni remplacer une politique en cours de modification. Si la garde refuse
de se fermer, le contrôleur conserve le compte et la session, suspend l’utilisation
des identifiants du proxy et permet une nouvelle tentative de restauration.

Quand le navigateur ou la machine démarre, le disque peut mettre plusieurs secondes à
répondre. Un démarrage commence donc par une seule attente, avant toute lecture, écriture
ou décision : la première réponse du stockage (`StorageService.opened`), pendant huit
secondes, ou une seule dès qu'un arrêt est demandé (`diskRead`). Les délais d'une seconde
qui suivent s'adressent à un stockage déjà ouvert. La base de l'appareil s'ouvre à part :
elle est attendue de la même façon avant de restaurer une protection demandée ou au premier
usage de l'appareil, une fois par worker et jamais sous le verrou d'état. Une autorisation
trouvée en place n'attend pas autant : la garde se ferme sans réponse du stockage en une
seconde, puis de la base en une seconde, ou deux si la route est toujours la nôtre.

Pendant cette attente, seule protège la garde que le navigateur a gardée. Rien ne distingue
encore un navigateur sans compte d'un navigateur qui aurait perdu ses règles et sa route :
le bloquer d'office couperait le premier. De même, si l'option WebRTC est désactivée, la
restriction que demande la coupure automatique attend la réponse du disque.

Passé ce délai, les règles du navigateur sont relues, souvent sur le même disque. Si le
stockage répond entre-temps, le démarrage reprend de lui-même. Si les règles répondent
seules, la garde de récupération se pose comme pour un stockage illisible. Si elles se
taisent aussi, rien n'est écrit ni conclu : la garde éventuelle d'une session précédente
reste en place, l'erreur est signalée et la restauration reprend à la réponse du disque.
Elle reprend de même quand seule la base de l'appareil a tardé.

Le même principe vaut quand il n'y a rien à protéger. Sans compte, ou sans protection
demandée, un worker qui trouve tout relâché (ni session, ni règle, ni réglage tenu par
l'extension, ce que la plateforme atteste par `verifyReleased`) ne repose pas la garde
pour la retirer aussitôt et ne réécrit rien.

## Modification des exclusions

Un changement des sites exclus est une transaction : elle écrit d'abord un journal en
attente, pose une garde avec sa route bloquante, puis valide la préférence. Là où cette
route ne peut pas être écrite (permission de navigation privée ou d'accès aux sites absente
sur Firefox, proxy tenu par une autre extension ou par une stratégie), le changement est
refusé avant l'écriture de son journal : rien n'est posé, et le popup affiche la cause à la
place du message générique.

Un changement qui ne laisse aucune exclusion en vigueur (liste vidée ou désactivée) n'a rien
à confiner tant qu'aucune protection n'est demandée : il est alors écrit tel quel, sans
transaction, une fois relâché, et vérifié relâché, ce que l'extension aurait encore en place
(route, règles, réglage WebRTC) ; si ce relâchement échoue, le changement revient à sa
transaction. Une écriture qui n'a pas pu être vérifiée est suivie d'une relecture : le worker
continue avec ce que le stockage contient. Cela vaut seulement pour une politique réglée, à
sa révision, et jamais après un échec de la garde au démarrage, ni pour un changement en
attente ou en échec, qui restent à la transaction. Ce qu'elle n'aurait pas pu obtenir, une
route ou le réglage WebRTC, ne fait alors obstacle à rien : le compte qui se connecte sur un
profil ne garde pas les exclusions du compte précédent, et leur retrait automatique ne
bloque plus le navigateur. « Réessayer » ne reprend qu'un changement en attente ou en
échec : sur une politique réglée, rien n'est posé.

Le retrait d'un compte refusé par le service attend la fin d'un démarrage en cours, et aucun
autre ne commence avant la sienne : il efface la marque de la garde temporaire, que ce démarrage
prendrait ensuite pour celle d'une connexion demandée. Si la protection était demandée, la
raison du départ du compte est gardée et affichée tant que la navigation reste bloquée.

Une modification arrêtée par un incident passager est reprise par une alarme, avec les délais
et la limite des reprises automatiques. Sans connexion à refaire, l'alarme termine la
modification et rétablit la session qu'elle suspendait. Quand une connexion est due, c'est
elle qui termine la modification avant de créer une session : une alarme ne fait qu'un essai
et ne compte que pour une reprise.

Une transaction déjà interrompue (version antérieure, permission retirée en cours de route,
politique WebRTC plus faible tenue par une autre extension) garde sa garde, comme avant ;
une déconnexion explicite la relâche. Elle n'exige plus la route bloquante, puisqu'elle se
termine sans rien router : la garde des requêtes seule confine le navigateur pendant que le
dernier choix appliqué est restauré, à condition qu'aucune route de l'extension ne subsiste
avec une autre politique. Si l'autorisation de trafic ne peut pas être retirée, si cette
garde ne peut pas être posée, si le contrôle du proxy ne peut pas être lu, ou si une route
de l'extension reste non vérifiée, la déconnexion échoue comme auparavant : le proxy est
déjà retiré, la garde et le journal en attente restent.

Quand seul le stockage refuse le dernier choix appliqué, l'arrêt se termine : le worker
continue avec ce choix, sans relire le journal, où la modification reste. Le champ facultatif
`withdrawnExclusions` de `fuzevpnSecurityState` en garde la révision, enregistrée avec l'arrêt :
aucun worker ne termine une modification en attente de cette révision ou d'une révision
antérieure. Chaque démarrage tente de remplacer ce journal, sans rien bloquer si le stockage
refuse encore. Le champ reste ensuite en place : chaque démarrage porte la liste en mémoire au
moins à cette révision, donc toute modification suivante en a une plus grande. Une liste déjà en
ordre dans le stockage n'est pas réécrite : une remise à zéro encore due la reconnaît à son contenu.
Un autre compte n'est adopté qu'une fois ce journal remplacé.
Deux cas restent possibles. Si le stockage refuse aussi l'enregistrement de l'arrêt, celui-ci est
annoncé en échec, et le worker suivant peut encore terminer la modification. Si le stockage avait
déjà validé la liste quand le navigateur, puis lui, ont refusé la suite, le worker suivant applique
cette liste.

Les lectures préalables des réglages natifs et des règles d’exclusion ont une
échéance. Son dépassement interrompt la validation et libère la commande d’arrêt.
Lorsque le VPN est arrêté, le contrôleur confirme l’enregistrement de
`fuzevpnTemporaryGuard` avant de poser une garde temporaire. Il retire le marqueur
après avoir libéré la garde. Un redémarrage entre la validation de la préférence
et cette libération permet de terminer le nettoyage en gardant le VPN à l’arrêt.
Après un démarrage refusé, une modification des exclusions provoque des événements qui le
relancent : il attend qu’elle finisse, comme pour un arrêt, sinon il prendrait sa garde pour
celle d’une connexion demandée.
Si elle a échoué alors que le VPN est demandé, ce démarrage lève d’abord la garde qu’elle a
laissée, même quand la liste relue ne contient aucun changement en attente : aucune session ne
peut être autorisée tant que cette garde est en place.

Un site exclu reste tel que l'utilisateur l'a choisi, sous-domaines compris, même quand une
nouvelle liste en fait un suffixe public. La règle des suffixes ne juge qu'un ajout qui couvre
les sous-domaines ; l'adresse exacte d'un suffixe est acceptée. Le service de fond refuse
lui-même un tel ajout, exceptions activées ou non, sauf si la liste enregistrée contient déjà ce
domaine avec ses sous-domaines.

Quand une nouvelle version refuse une autre destination de la liste enregistrée (nom local ou
domaine réservé), seule cette entrée est écartée à la lecture. La liste réduite est enregistrée
une fois `fuzevpnPreferenceOwner` réglé, car une remise à zéro encore due reconnaît la liste du
compte précédent à son contenu. Une modification interrompue n'est pas réduite : elle reste
fermée jusqu'à un arrêt explicite.

## Arrêt et reprise

`runStop` donne la priorité à l’arrêt explicite du VPN et à la déconnexion du
compte pendant leur nettoyage local. Les changements de permission et les réglages
de protection attendent cette étape, puis réévaluent l’état obtenu sans attendre
la révocation distante du compte. Une erreur de nettoyage conserve le choix
d’arrêt. Si le serveur a déjà refusé le compte, le nettoyage termine aussi le
retrait du profil invalidé. L'enregistrement d'un échec de connexion est attendu de même.
Quand il n'y a rien à attendre, rien n'est attendu : les commandes gardent leur ordre
d'arrivée. Après une attente, une commande reçue depuis (connexion, changement
d'emplacement, déconnexion, fermeture ou ouverture d'un compte) garde la main : la
permission rendue n'a plus d'effet propre, et le réglage est enregistré puis appliqué à la
session ou à la garde en place, sans annuler cette commande. Un emplacement choisi sans
demander de connexion n'est pas une telle commande.

L'ordre est noté dès sa réception dans la clé `fuzevpnStopOrder` (`disconnect` ou
`logout`), sans que l'arrêt attende cette écriture, et retiré après la dernière étape. Un
worker qui la trouve au démarrage termine l'arrêt avant toute restauration : il relâche ce
qui reste en place et, pour `logout`, ferme aussi le compte, même si la garde du trafic est
refusée à ce worker (proxy tenu par une autre extension, par exemple). Il lit cet ordre pendant
qu'il ferme la garde : les lectures natives sont alors écourtées dès les premières, et leur
silence ne retient pas cet arrêt plus de cinq secondes. Une connexion demandée entre-temps retire
l'ordre et rend à ces lectures leur délai normal ; la garde que ce délai écourté n'a pas pu
fermer est fermée de nouveau avant elle. Tant qu'un ordre reste noté,
une alarme ou un événement qui aurait reconnecté le VPN reprend l'arrêt. Une demande de
connexion retire l'ordre, et n'enregistre la protection demandée qu'une fois ce retrait
confirmé ; un compte qui se connecte n'hérite jamais de la fermeture du précédent. Un worker
lit l'ordre laissé par le précédent avant d'en écrire un autre : une fermeture de compte
interrompue est menée à son terme, même si une déconnexion ou une connexion est demandée
avant cette lecture. Sans compte ouvert, une demande de connexion est refusée sans rien
demander ni bloquer.

La route est retirée en premier, puis le réglage WebRTC et les règles. Les alarmes et la
purge de la session s'effacent en parallèle : elles ne retardent rien, leur attente est
bornée par `SECONDARY_CALL_TIMEOUT_MS`, et leur refus est signalé sans bloquer de nouveau la
navigation ; une confirmation tardive n'en est pas un. Chaque étape d'un arrêt demandé est refaite une fois si elle est refusée. La même
borne vaut pour les autres écritures qu'un arrêt pourrait attendre : l'historique des points
d'accès, dont le dépassement fait échouer la connexion, l'enregistrement de la session et la
liste des emplacements récents.

La lecture qui précède le retrait de la route, pour retenir le point d'accès, dure une seconde
au plus et n'est pas refaite. Pendant un arrêt, son silence compte comme celui des autres : la
lecture suivante n'attend plus que 0,1 s. Le retrait lui-même est attendu sans limite : tant que
le navigateur ne l'a pas accepté, l'état reste « disconnecting ». S'il l'accepte sans pouvoir
ensuite en confirmer l'effet, l'arrêt se termine et `confirmRouteReleased` relit le contrôle du
proxy sans le presser. Si la route est encore à l'extension, qu'aucune protection n'est demandée
et qu'aucune commande n'est arrivée depuis, l'arrêt est refait une seule fois ; un second refus
est annoncé, sans bloquer la navigation.

Le popup montre l'arrêt dès le clic (`requestStop`), sans attendre le worker : « Déconnexion… »
et un bouton grisé, comme dans l'état que le worker publie en commençant. Cet affichage local
dure jusqu'à la première publication de l'arrêt, qui prend le relais, ou jusqu'à une réponse, une
erreur ou un changement de worker. Quatre secondes après le clic, ou après le premier état
« disconnecting » reçu par un popup qui vient de s'ouvrir, `disconnectSlow` dit que le navigateur
tarde à répondre. Si le worker n'a encore rien publié, le bouton redevient cliquable : un second clic
rejoint l'arrêt en cours. Un blocage non vérifié garde le titre du panneau, dont seul le texte
d'aide annonce l'arrêt.

Si une déconnexion échoue avant même que le profil puisse être publié, une
demande d’état du popup (`get_snapshot`) peut reprendre le nettoyage local.
Les lectures passives liées aux requêtes réseau ne déclenchent pas cette reprise.

Sur Chromium, une demande d'identifiants du proxy n'est servie qu'à une requête partie par
une route que l'extension a vérifiée. Ces routes vérifiées sont conservées en stockage de
session (`fuzevpnVerifiedProxyRoutes`) : la requête qui réveille le worker, partie avant
lui, retrouve la sienne et reçoit ses identifiants au lieu d'être annulée. Tout changement
des réglages du proxy efface ces routes avant toute autre chose ; cela suppose que le
navigateur signale un changement de réglages avant les événements des requêtes qui le
suivent. Un stockage de session absent ramène au comportement précédent.

La connexion de démarrage suit la restauration. Les commandes et le popup
obtiennent l’état restauré sans attendre la connexion (`ready()`). Ce qui
a besoin de la session l'attend : la lecture de la session active, la garde des routes de
Firefox (les onglets que le navigateur restaure ne sont pas refusés pour être arrivés un
instant trop tôt) et une action sur un emplacement tant qu'aucun catalogue n'est connu.
Une restauration que la garde du trafic refuse n'est relancée par un simple lecteur qu'au
plus toutes les `RESTORATION_RETRY_MS` ; un stockage illisible reste relu à chaque appel.

Les reprises automatiques s'espacent d'un palier à l'autre, et ce palier n'est remis à zéro
qu'après une connexion restée stable `STABLE_CONNECTION_MS` : une connexion qui tombe aussitôt
ne ramène pas au délai le plus court. Chaque délai est décalé au hasard de `RETRY_SPREAD`,
pour que des installations coupées ensemble ne reviennent pas ensemble. Un essai demandé par
l'utilisateur avant la fin d'un délai ne le prolonge pas : s'il échoue, la reprise prévue
garde son heure et son palier, sauf délai plus long imposé par le serveur. La cause d'une
reprise en attente (`retryCause`) est conservée avec son échéance : elle reste affichée
après un redémarrage du worker, et tant que la protection est demandée sans être établie,
un changement de préférence ou d'emplacement ne l'efface pas.

Un refus local (stockage, alarme, identité de l'appareil), une réponse inattendue du service
ou une preuve refusée, que l'horloge a pu mal dater, est un incident passager : une session
encore valable est gardée, et une connexion à faire est reprise avec les mêmes délais,
`MAX_LIMITED_RETRIES` fois au plus. Ensuite, seule une demande de l'utilisateur relance les
essais. Un emplacement choisi que la liste ne contient plus suit la même règle : le service
retire un serveur en maintenance, pour quelques minutes en général. Les reprises automatiques
annoncent alors un serveur temporairement indisponible (`proxy_unavailable`), puis la dernière
demande de choisir un autre emplacement (`invalid_location`). Un clic pendant l'attente ne
compte pas et garde la reprise prévue ; sans reprise prévue, il l'apprend aussitôt. Un navigateur qui ne répond plus en est un aussi, même pour la garde : la navigation
reste bloquée jusqu'à la reprise. Un refus définitif ou un refus de la garde ne devient pas
une reprise pour autant.

Un réglage ou une permission qui change pendant une demande de session remplace cette
tentative sans la relancer. La fin de la demande, quelle qu'elle soit, règle la suite : la
reprise après une session reçue ou un refus réparable, la cause après un refus définitif,
l'échéance du marqueur après une absence de réponse. Rien ne reprend après un arrêt demandé.

Sur Firefox, la décision de route d'une requête est lue une fois pour les requêtes qui
arrivent ensemble et gardée une seconde au plus, tant que rien de ce qui la fonde n'a
changé. Une requête à cheval sur un changement d'état est décidée à nouveau sur l'état
courant, trois fois au plus, au lieu d'être annulée. Accorder une permission relance la
connexion demandée, comme sur Chromium ; le seul consentement aux données ne relance rien.
When a shared route read expires, only the request which opened it is cancelled: the others
read again, each within its own deadline.

L'expiration d'une session n'est pas une tentative échouée. Lorsque la protection reste
demandée, la reconnexion est faite aussitôt, après le retrait de la session expirée et la
pose de la garde, sans attendre le premier délai de reprise ni l'entamer. Son alarme reste
posée pour un worker qui s'arrêterait avant. Si cette reconnexion échoue, les délais
habituels s'appliquent. Une création sans réponse, un blocage de capacité ou un délai
imposé par le serveur gardent leur propre échéance. Si la session expire pendant
la restauration, le contrôleur la retire lui-même et confie la reconnexion à la
fin du démarrage, sous réserve d’une demande d’arrêt plus récente. Après une veille, ou une
horloge reculée, une alarme peut arriver en retard alors que le worker répond encore : la
première lecture de l'état (`ready()`) qui trouve la session expirée ou la reprise due fait
alors ce que l'alarme aurait fait, une seule fois et sans attendre le réseau.

Depuis Chrome 153, une alarme reposée après un recul de l'horloge peut rester muette jusqu'à
l'heure d'avant. Sans fenêtre de l'extension ouverte, le vrai secours est alors la page
demandée, même bloquée : elle démarre un worker arrêté, ou prévient celui qui tourne
(`noteRequest()`, sur Chromium ; sur Firefox, chaque requête lit déjà l'état). Cette voie ne
concerne que la reconnexion en attente. Elle ne touche jamais à une session en cours, ne
relance aucun démarrage, regarde l'échéance une fois par seconde au plus et ne traite pas
deux fois la même en moins de `RESTORATION_RETRY_MS`. L'alarme et la page qui arrivent
ensemble ne font qu'une tentative.

Ce silence touche alors toutes les alarmes de l'extension, y compris celles d'une session en
cours : Chrome retient l'heure de la dernière alarme livrée et n'en livre plus aucune tant que
l'horloge ne l'a pas repassée. `SilentAlarmWatch` note donc l'heure de chaque alarme reçue, en
stockage de session, qui dure aussi longtemps que cette règle. Au démarrage du worker, à une
requête de page ou à un changement d'état, une horloge en retard sur cette heure fait
commencer une veille : toutes les `SILENT_ALARM_CHECK_MS`, ce que les alarmes auraient fait est
fait s'il est temps. Une session en cours est ainsi renouvelée à l'heure tant que des pages
sont demandées, au lieu d'expirer. La veille ne garde pas le worker en vie : Chrome réserve
cette pratique aux appareils gérés. Quand plus rien ne l'occupe, le worker s'arrête, et la
première page demandée recommence la veille ; si la session a pris fin entre-temps, cette page
peut échouer une fois. La veille s'arrête dès que l'horloge a repassé la dernière alarme ou
que plus aucune session n'est en cours : une session ordinaire n'en coûte rien.
Firefox n'a pas cette règle et n'a pas cette veille.

Le statut `blocked` est déduit à la lecture de l’état publié. Le statut enregistré
reste intact. L’indication disparaît dès que la garde du trafic est relâchée.
`retryAfterSeconds` indique le délai restant depuis la réception de la réponse.
Pendant la vie du worker, une horloge monotone mesure le temps écoulé.
Un arrêt explicite retire l’alarme de reconnexion. L’échéance imposée par le
serveur reste applicable à une nouvelle demande du même titulaire, y compris
après redémarrage. Un changement de titulaire libère cette attente.

## Emplacements et appareils

`locationsStatus` et `locationsError` font partie du modèle partagé. L'interface différencie
un chargement ou une erreur d'un catalogue chargé réellement vide. La suppression d'un
appareil ne peut pas publier une réponse obsolète dans un compte remplacé.

Sur une connexion active, `withStagedMode` prépare le passage entre les modes
manuel et automatique avant de demander une nouvelle session. Un refus de cette
écriture laisse la session en place. Tant que la sélection reste en cours,
`previousAutomatic` permet au worker qui redémarre de retrouver le mode précédent.

Pour valider le choix, `commitLocationSelection` enregistre ensemble le mode,
la destination et l’état de protection. Un refus `server_full` permet de retenir
la cible demandée tout en gardant la session précédente. Le lieu sélectionné
et le lieu actif peuvent alors différer. Si la vérification échoue après
l’écriture, le contrôleur tente de rétablir les valeurs précédentes. La fin
d’une ancienne sélection ne peut pas restaurer un compte déconnecté entre-temps.
Une échéance corrigée pendant cette écriture, par une alarme par exemple, garde le
lieu choisi. Une restauration refusée au même moment attend son tour pour noter sa
reprise : elle ne réécrit pas l’ancien lieu.

Un choix reste celui de l'utilisateur quand la session change d'état au même moment. Si la
session quittée se termine avant le changement, la reconnexion suit l'emplacement demandé et
son mode. Un choix fait pendant l'application d'une exclusion, d'un réglage ou d'un
renouvellement déplace la session en place : la réponse n'est « ok » qu'une fois le tunnel
arrivé là, et dit sinon qu'une autre commande a pris la suite. Fait pendant une restauration
que la garde refuse, il remplace la session gardée pour elle, même si un réglage ou un
événement du navigateur relance cette restauration pendant qu'il s'enregistre. Fait alors
qu'une modification des exclusions est interrompue, il la termine d'abord : aucune session
n'est créée avant. Si elle ne peut pas l'être, la session en place est abandonnée et sa
reprise mène à ce choix.
Un réglage de protection ou un changement de permission reçu entre-temps n'abandonne pas cette
session : elle attend, navigateur bloqué, que la modification soit terminée.
Une déconnexion reçue pendant un changement garde l'emplacement demandé et son mode : elle
les enregistre ensemble une fois la protection retirée et l'arrêt noté, sans rien reconnecter,
et la connexion suivante y mène. Elle n'attend pas plus de `SECONDARY_CALL_TIMEOUT_MS` son tour
derrière les autres préférences : passé ce délai, ou si l'enregistrement est refusé, l'arrêt
se termine avec l'emplacement précédent, que l'état publié indique et que le popup annonce.
Un choix plus récent, fait depuis une autre fenêtre par exemple, l'emporte toujours. Un
changement interrompu par une autre commande laisse l'emplacement précédent, que la réponse
et l'état publié indiquent.

Chaque ouverture du sélecteur possède sa propre génération (`locationDialogEpoch`).
Une publication qui confirme le choix automatique peut fermer le dialogue initial
si la réponse directe s’est perdue. Une réponse de l’ouverture précédente ne
ferme pas un dialogue rouvert et ne change ni sa recherche ni son erreur.

La cause de suspension pour limite d’appareils survit au redémarrage. Lorsque
la réponse à une suppression se perd, l’absence de l’appareil dans une liste
incomplète ou de quota inconnu ne confirme pas sa suppression. Une liste
complète indiquant une place libre permet de proposer une nouvelle tentative.
Après une suppression confirmée, la connexion peut reprendre automatiquement si
la protection reste demandée.

## Compatibilité des données

Les clés existantes `fuzevpnState`, `fuzevpnProxySession`, `fuzevpnSecurityState`,
`fuzevpnLanguage`, les exclusions et leurs journaux, les favoris et la base IndexedDB
`fuzevpn-device-identity` sont conservés. Les identifiants du proxy restent en stockage de
session. Aucun profil, jeton ou clé d'appareil n'est importé depuis une autre identité.

Quand le serveur confirme la suppression du navigateur, sa ligne disparaît aussitôt.
Si IndexedDB refuse l'effacement, le champ facultatif `pendingDeviceCleanup` de
`fuzevpnState` retient l'identifiant supprimé pour ce compte. La prochaine lecture des
appareils ou tentative de connexion reprend le nettoyage local sans répéter la suppression
distante. Elle conserve toute identité de remplacement. Une correction du titulaire du
profil invalide le marqueur, la liste et les lectures en cours.

Une ligne d'appareil illisible ne suffit pas à conclure que le navigateur est absent.
La vérification après un refus `not_found` examine aussi les identifiants des lignes
masquées et conserve l'identité si un identifiant manque. Après inscription, une liste déjà
chargée compte aussitôt le navigateur inscrit et ignore les lectures antérieures.

`fuzevpnSecurityState` peut aussi porter six champs facultatifs liés aux reprises :
`retryCause`, `backoffLevel` (le palier atteint), `connectedSince` (le début de la
connexion en cours), `limitedRetries` (les reprises déjà faites après un incident passager
ou après un réglage rendu), `heldSince` (depuis quand un réglage tenu par une autre extension
est la seule cause de l'arrêt) et `nextRetryAfterMs` (la durée de l'attente que `nextRetryAt`
termine). Une version antérieure les ignore ; absents, le palier repart du nombre de
tentatives, comme avant, et un réglage rendu attend un clic. Une session de compte en échec de renouvellement porte
un champ facultatif `failures` : le délai entre deux tentatives continue de croître d'un
worker au suivant. Le champ facultatif `unanswered` y indique que ce délai suit un essai
resté sans réponse.

Deux ajouts restent compatibles avec les données existantes. `fuzevpnSecurityState` peut
porter un champ facultatif `suspensionCause` (refus du service, compte terminé, permission
manquante ou panne locale qui n'est plus reprise) : la cause d'une protection suspendue reste
affichée jusqu'à la tentative suivante, même après un redémarrage du worker. Une permission
rendue lève sa suspension, y compris au démarrage, et la connexion demandée reprend. Le nom
d'un réglage tenu par une autre extension n'est gardé qu'en mémoire : son message disparaît
quand le réglage revient. Quand elle tient à la fois le proxy et WebRTC, le message est
celui du proxy, seul à dire quoi faire ; celui de WebRTC ne reste que s'il est seul tenu. Un
navigateur qui met plus d'une seconde à répondre fait d'abord afficher celui de WebRTC. Si
ce réglage était la seule cause de l'arrêt (`heldSince`), la connexion reprend alors
d'elle-même : après une seconde, puis 30 secondes, 1, 2 et 5 minutes si des extensions se
disputent le réglage, cinq fois au plus. Le compte repart de zéro après un clic, une
connexion de cinq minutes ou une prise d'au moins cinq minutes. Le proxy doit être à FuzeVPN
ou revenu à la valeur normale du navigateur : le niveau de contrôle ne dit pas qu'un autre
VPN de moindre priorité fait déjà passer les pages, et cette reprise ne prend jamais sa
place, pas même au démarrage qui suit une mise à jour. Une reprise après un échec ordinaire
(réseau, serveur) ne fait pas cette vérification. Un refus du service que ce réglage
recouvrait est affiché de nouveau et attend l'utilisateur, de même qu'une permission encore
manquante. Dans Firefox, la préconnexion déjà désactivée par une autre extension,
comme un bloqueur de publicités, convient à la protection ; une extension qui l'active
empêche la connexion et bloque.
Firefox la dit désactivée dès qu'un seul de ses trois mécanismes l'est (préchargement des
liens, connexions spéculatives, préchargement DNS) : une préférence changée à la main sous une
autre extension peut donc en laisser deux actifs sans que FuzeVPN le voie.
La politique WebRTC déjà tenue par une autre extension convient aussi, dans chaque navigateur,
si elle est exactement celle que la protection demande ; une politique plus faible bloque.
Dans les deux cas, le navigateur garde la demande de FuzeVPN, qui prend le relais quand
l'autre extension part. Firefox signale chaque écriture de l'extension qui tient un réglage,
même sans changement : un échec déjà enregistré ne l'est donc pas une seconde fois.
Une cause absente ou inconnue ne fait afficher aucun motif. Outre les modifications d’exclusions hors connexion, la
clé `fuzevpnTemporaryGuard` identifie une garde temporaire posée face à des données
illisibles au démarrage. Sa clé distincte permet de conserver cette information
sans réécrire le compte ni l’état de sécurité illisibles. La clé `fuzevpnStopOrder`,
présente le temps d'un arrêt seulement, est distincte pour la même raison ; une version
antérieure l'ignore.

Le dernier réglage de sécurité demandé est toujours enregistré et appliqué, même si une
autre commande a pris la suite pendant son application.

`fuzevpnSecurityState` peut aussi porter un champ facultatif `proxyCreationUncertainUntil` :
l'heure à laquelle une création de session restée sans réponse cesse de suspendre les
reprises automatiques, soit `PROXY_CREATION_UNCERTAINTY_MS` après son envoi. Cette durée
doit couvrir la durée de vie d'une session proxy : passé ce délai, la session que la demande
a pu créer a expiré et la reconnexion reprend seule. C'est une limite : les deux moyens
ci-dessous y mettent presque toujours fin bien avant. Aucune autre demande n'est signée tant
que la première peut encore créer une session, sauf si l'utilisateur réessaie lui-même. Pour
qu'une simple coupure du réseau ne mène pas là, un renouvellement lit d'abord la liste des
emplacements, sans identifiant : si cette lecture échoue faute de réseau, aucune création
n'est partie et aucun marqueur n'est posé. Toute autre issue de cette lecture laisse le
renouvellement se faire. Une connexion et un changement d'emplacement lisent de même
l'abonnement et les emplacements avant de créer une session.

`navigator.onLine` peut être faux à tort aussi longtemps que le navigateur tourne : il ne
décide jamais seul. Une demande de l'utilisateur et une reconnexion n'en tiennent pas compte,
et la réponse du serveur aux lectures ci-dessus vaut preuve de réseau. Il ne fait que
retarder, une fois, un renouvellement automatique qui a encore le temps d'attendre : l'essai
suivant, `REFRESH_RETRY_MS` plus tard, interroge le serveur quoi que dise le navigateur.
Une erreur `5xx` de cette lecture retarde de même un renouvellement automatique, tant qu'un
autre essai peut suivre à temps, délai imposé par le serveur compris : une création envoyée à
un service arrêté pour un instant resterait sans réponse sûre. Au dernier essai, la liste des
sessions est lue à son tour. Si elle échoue aussi, le service est en panne : rien n'est
envoyé, et la reconnexion part de la fin de la session. Sinon, la création a sa chance.

D'abord, une demande sans réponse est renvoyée telle quelle, avec la même preuve, après chaque
délai de `CREATION_REPEAT_DELAYS_MS` et pendant `CREATION_REPEAT_WINDOW_MS` au plus. Le
serveur enregistre le numéro unique de la preuve et la session dans une même transaction, et
refuse ce numéro ensuite : toutes ces demandes ensemble créent une session au plus. Le refus
d'un renvoi ne dit rien de la première demande, qui reste sans réponse. Une réponse reçue mais
illisible, une erreur du serveur ou une session qui n'est plus voulue ne sont pas renvoyées.

Ensuite, le serveur est interrogé toutes les `CREATION_CHECK_MS` sur les sessions du compte
(`GET /v1/proxy/sessions`). Le champ facultatif `proxyCreationSignedAt`, la date de la preuve,
accompagne pour cela le marqueur. Une session active de cet appareil que ce navigateur ne
connaît pas est celle dont la réponse s'est perdue : ses identifiants sont perdus avec elle,
elle est révoquée, et la connexion reprend. S'il n'y en a pas, la connexion reprend dès que
l'heure du serveur, lue dans l'en-tête `Date`, dépasse `PROOF_VALIDITY_MS` et
`API_TIMEOUT_MS` après la preuve : le serveur n'accepte alors plus cette demande, où qu'elle
soit restée. Une preuve datée d'au moins deux fois `PROOF_VALIDITY_MS` en avance sur le
serveur a été refusée elle aussi.
L'heure de l'appareil ne décide de rien. Une session en cours continue pendant ce
temps. Son renouvellement est refait avant sa fin si la session perdue est retrouvée ; sinon,
la connexion revient en général environ une minute après cette fin. Une révocation non confirmée ou un
serveur injoignable font attendre le contrôle suivant. Un serveur en panne ou qui limite les
demandes est interrogé moins souvent. Aucune panne rencontrée entre-temps ne repousse la
reprise au-delà de `proxyCreationUncertainUntil`.

Quand le serveur ne peut pas répondre (route absente, liste illisible, heure absente, aucune
session de cet appareil dans la liste, ce qui peut vouloir dire qu'elle les omet), le champ est
retiré et l'attente entière s'applique. Chaque suspension ainsi levée compte pour un palier des
reprises : un serveur qui ne répond jamais est interrogé de moins en moins souvent, et son
quota de demandes n'est pas épuisé. Une version antérieure ignore ce champ. L'alarme de ce
contrôle est posée avec le marqueur, avant l'envoi : un worker arrêté pendant l'attente laisse
ainsi de quoi reprendre.

Un marqueur enregistré sans le champ `proxyCreationUncertainUntil`, par une version antérieure
ou après un refus qui suspend les reprises pour sa propre cause, suspend jusqu'à son
règlement, comme auparavant ; le refus d'une permission conserve le champ. L'alarme posée
pour cette heure s'accompagne toujours de `nextRetryAt`, que le popup affiche. Si la fin de
la suspension ne peut pas être enregistrée à l'alarme, une nouvelle alarme est posée
`REFRESH_RETRY_MS` plus tard.

Cette heure et celle du marqueur ci-dessous sont des heures de l'horloge du système. Une
heure lue au démarrage à plus de `PROXY_CREATION_UNCERTAINTY_MS` dans le futur a été écrite
par une horloge reculée depuis : elle est ramenée à cette durée à partir de maintenant,
puisqu'aucune session ne vit plus longtemps. Une horloge avancée depuis ne se distingue pas
du temps écoulé : l'échéance tombe alors plus tôt. Pendant la vie du worker, ces échéances
et celle de la prochaine reprise suivent aussi une horloge monotone : un recul de l'horloge
les ramène avec elle. Au démarrage, `nextRetryAfterMs` borne de même la prochaine reprise.
Si l'heure lue dépasse cette borne, l'horloge a reculé et l'alarme reposée peut rester muette :
la reprise est alors faite aussitôt, une fois par recul puisque sa nouvelle date est
enregistrée. Un refus `rate_limited` et une création sans réponse gardent leur attente.
Un délai imposé par le serveur n'est jamais raccourci.

Le marqueur `proxyCleanupUncertain` signale qu'une session proxy a pu être créée sans que
son identifiant soit connu : elle ne peut pas être révoquée, et une fermeture de compte
indique alors des sessions non confirmées. Il porte un champ facultatif
`proxyCleanupUncertainUntil` : l'heure à laquelle toute session qu'il désigne a expiré, soit
`PROXY_CREATION_UNCERTAINTY_MS` après le dernier incident. Passé cette heure il ne reste rien
à révoquer : le worker qui démarre, ou la fermeture de compte, lève le marqueur. Une
connexion réussie ou un renouvellement ne repoussent pas cette heure ; une nouvelle session
restée inconnue la repousse. Un marqueur enregistré sans ce champ par une version antérieure
est daté par le premier worker qui le lit, puisque ses sessions existaient avant lui. Une
création sans réponse qui suspend encore les reprises jusqu'à une heure plus tardive garde
le marqueur jusque-là.

Une alarme de renouvellement peut être remise en retard, après une veille par exemple, à un
worker dont la restauration a déjà remplacé la session expirée. Elle ne renouvelle pas la
session créée depuis sa remise, qui a son propre renouvellement.

Le serveur date les sessions proxy à son heure. Quand l'horloge de l'appareil retarde, la
session reçue porte cet écart (`clockLagMs`), mesuré depuis l'envoi de la demande : son
renouvellement, sa fin et l'envoi de ses identifiants suivent alors l'heure de l'appareil.
Une session enregistrée sans ce champ par une version antérieure garde les dates du serveur.
Quand l'horloge recule pendant la vie du worker, l'écart mesuré par l'horloge monotone
s'ajoute à ce champ et les alarmes sont reposées. Un worker qui trouve une session émise
plus tard que maintenant la renouvelle aussitôt. En attendant, il la fait finir au plus tard
comme si elle venait d'être émise. L'alarme de ce renouvellement peut rester muette : une
lecture de l'état le lance si rien n'est venu après `REFRESH_RETRY_MS`.

Le serveur refuse une preuve datée à plus de deux minutes de son heure
(`device_proof_invalid`). L'en-tête `Date` de ce refus, s'il est présent et sans `Age`, donne
l'heure du serveur (`ApiError.serverTime`). Quand elle s'écarte de la date de la preuve de plus
de `PROOF_CLOCK_GAP_MS`, la demande est refaite une seule fois, signée à l'heure du serveur. La
session reçue porte alors l'écart mesuré, négatif quand l'horloge avance. Cet écart ne sert
qu'à cette demande et n'est gardé que par la session : son renouvellement date sa première
preuve avec lui, pour ne pas dépenser une demande refusée à chaque fois, et toute autre
demande part de l'heure locale. Un écart nul retire le champ, que le stockage refuse à zéro.

Un renouvellement refusé de la sorte ne garde la session en cours que si le serveur a donné
son heure : la fin de la session est d'abord recalée dessus. Ce recalage ne peut que
l'avancer, car une date fausse ne doit pas prolonger une session. Sans cette heure, l'horloge ne
peut pas dire si la session est finie : la protection s'arrête et les reprises limitées
suivent. Une horloge fausse de quelques heures est ainsi suivie ; de plusieurs jours, la
connexion chiffrée peut échouer avant toute réponse.

Des identifiants refusés par le proxy suspendent les reprises. Si la connexion durait
depuis au moins cinq minutes, ou si l'horloge a reculé depuis, la session est d'abord
remplacée une seule fois, comme une session expirée. Il en va de même quand elle est finie
d'après les dates du serveur lues sans l'écart enregistré : l'horloge qui avançait a pu être
remise à l'heure avant le démarrage de ce worker.

Les sites exclus et les préférences d’emplacement (favoris, récents, choix automatique)
restent dans le profil du navigateur après la déconnexion pour que le même compte
les retrouve. La clé `fuzevpnPreferenceOwner` contient une empreinte SHA-256 de
l’identifiant du titulaire.

Lorsqu’un autre compte se connecte sur le même profil, le contrôleur enregistre
la nouvelle empreinte avec les étapes de remise à zéro à effectuer. Il retire
chaque étape terminée. Après une interruption, seules les étapes restantes
reprennent. Deux mécanismes préservent les modifications du nouveau titulaire.

- Les exclusions doivent être stabilisées. Le contrôleur ne les réinitialise que
  si leur empreinte correspond toujours au contenu laissé par le compte précédent.
- Le champ facultatif `reset` des préférences d’emplacement identifie la dernière
  remise à zéro effectuée. Reprendre cette même étape laisse les choix récents intacts.

Sans empreinte enregistrée, par exemple après une mise à jour, le compte présent
devient propriétaire sans effacement. Le dernier emplacement sélectionné, conservé
avec l’état de sécurité, survit à la déconnexion : le même compte le retrouve proposé à sa
connexion suivante, et un catalogue reçu vide ne l'efface pas. Il est oublié avant que l'empreinte d'un autre titulaire soit enregistrée.

Les lectures des préférences et du cache de compte ont une échéance d’une seconde.
Si le propriétaire des préférences reste illisible, le contrôleur peut annoncer
`profileRetryAt`. Un popup visible peut alors redemander le profil au bout de
trente secondes. Un délai plus long imposé par le serveur reste prioritaire.

La clé `fuzevpnAccountCache`, en stockage de session, conserve le catalogue tel que l'API
l'a renvoyé en dernier et l'heure du dernier rechargement complet du compte (profil,
abonnement et catalogue). Un worker qui démarre affiche ce catalogue aussitôt, et ne relit
pas le compte auprès de l'API si ce rechargement date de moins de
`ACCOUNT_REFRESH_INTERVAL_MS` (une heure). L’actualisation initiale du popup, la
relecture de l’abonnement et du catalogue à la connexion et le renouvellement de
la session de compte restent indépendants de ce délai.
L'enregistrement désigne son compte par la même empreinte SHA-256 que
`fuzevpnPreferenceOwner` et n'est jamais rendu à un autre compte ; il est retiré à la
fermeture du compte et disparaît avec la session du navigateur, dont le premier worker
relit donc toujours l'API. Un cache absent, illisible ou invalide revient au comportement
précédent : une lecture de l'API au démarrage. Si la protection demandée attend (suspension
ou reprise datée) et que ce cache ne peut pas être enregistré, cette lecture est laissée au
popup : des workers successifs n'interrogent pas l'API à chaque réveil.
Un démarrage refusé (proxy ou WebRTC tenu par une autre extension ou par l'administrateur,
permission manquante) s'arrête avant cette lecture. Elle se fait alors à l'ouverture du popup
et sur « Réessayer », jamais au démarrage, ni sur un événement du navigateur, ni à
l'interrogation régulière du popup. Le refus, le blocage et la protection demandée n'en sont
pas changés. Les essais de démarrage suivants gardent la liste reçue et publient toujours la
cause qu'ils connaissent. Une session de compte expirée, ou dont le renouvellement attend une
réponse, n'est pas utilisée : le popup dit que la liste n'a pas pu être lue, et le compte
reste enregistré jusqu'à la restauration.
Un réglage ou une permission rendus pendant ce démarrage peuvent arriver après sa lecture, et
aucun autre événement ne les annonce : le démarrage est alors refait une fois.

Un enregistrement `fuzevpnPendingProxyRevocations` illisible est remplacé lors d'une
déconnexion ou d'une fermeture de session explicite, une fois le nettoyage inconnu
enregistré durablement ; une simple erreur de lecture ne le remplace jamais.

La clé `fuzevpnVpnAddresses` conserve, par emplacement, la dernière adresse IPv4 mesurée
à travers le VPN. Sa lecture en arrière-plan ne retarde ni le popup ni une nouvelle
mesure. Une adresse retrouvée peut compléter l’affichage du lieu courant tant
qu’aucune mesure n’a commencé. Chaque confirmation actualise l’ordre de conservation
en mémoire, même lorsque l’écriture est différée. L’adresse mémorisée n’est jamais
exportée comme une mesure. Une mesure qui échoue efface l’adresse affichée.
Ce cache ne contient ni adresse personnelle ni IPv6. Il est lié à l’emplacement
et reste disponible après une déconnexion du compte. Une adresse de plus de
trente jours est retirée de la clé dès la lecture suivante par le worker.
La notice de confidentialité embarquée décrit cette conservation
dans les soixante-dix langues.

## Sessions de compte renouvelables

Le serveur convertit une session classique en session renouvelable : un jeton d'accès
d'une heure et un jeton de renouvellement. `AccountSessions`
(`src/core/background/account-sessions.ts`) demande cette conversion au premier appel
authentifié, renouvelle le jeton d'accès cinq minutes avant son expiration ou après un
refus `401`, et déconnecte avec le jeton de renouvellement. Le contrôleur garde le jeton
de connexion comme identité du compte ; `RenewingApi` présente à sa place le jeton
d'accès courant sur chaque route de compte, et l'envoi des diagnostics passe par le même
remplacement.

Chaque conversion ou renouvellement est enregistré avant son envoi, avec sa route, son
jeton et son identifiant de demande, puis renvoyé à l'identique tant que le serveur n'a
pas répondu, y compris par le worker suivant. Les nouveaux jetons et le retrait de la
demande sont écrits ensemble. Une panne du renouvellement conserve le compte et
s'affiche comme une erreur réseau, sans laisser de création de session proxy dans le
doute. Le compte ne prend fin que sur un refus du serveur, ou à l'échéance du droit de
renouveler. Un serveur qui ne connaît pas la conversion répond `404` : la session
classique continue et la conversion est redemandée un jour plus tard.

Quand aucun serveur n'a répondu au dernier essai, la connexion suivante, demandée ou
automatique, le renvoie sans attendre la fin de son délai (`hasten()`), mais jamais moins de
deux secondes après le précédent. Un changement de lieu et le renouvellement de la session
proxy en cours font de même. Un délai qui suit une réponse, quelle qu'elle soit, est toujours
attendu en entier.

Une conversion dont la réponse s'est perdue reste en attente, même si une répétition
reçoit `404` ou `400` : pendant un déploiement, cette réponse peut venir d'une seule
instance du serveur. Si ces réponses persistent au moins un jour sans réponse
différente, le contrôleur peut interroger le profil pour vérifier le jeton,
y compris après l’ancienne échéance. Un refus confirmé met fin au compte et
l’extension demande au serveur de terminer la session que la conversion a pu
laisser. Une vérification interrompue ou incertaine garde la conversion en attente.

La lecture initiale et la relecture préalable à l’écriture de l’état des sessions
expirent chacune au bout d’une seconde. Si la relecture échoue, l’écriture est
abandonnée pour préserver les données que le worker n’a pas pu lire.

La clé `fuzevpnAccountSessions` contient ces jetons et la demande en attente. Elle ne
conserve que la session du compte présent dans `fuzevpnState` : celle d'un compte qui
quitte le stockage en est retirée aussitôt. Si une session y reste sans son compte, le
worker suivant demande une fois au serveur de la terminer, puis l'oublie quelle que soit
la réponse. Ces valeurs n'apparaissent ni dans
l'état publié, ni dans les journaux, ni dans les rapports de diagnostic. Une version
antérieure de l'extension ne sait pas utiliser une session convertie : elle demande une
nouvelle connexion.

## Consentement et envoi des diagnostics

L’envoi manuel, la modification du consentement automatique et l’effacement
de l’historique utilisent leur propre contexte `workerId` et `accountEpoch`.
Un effacement invalide les opérations susceptibles de reprendre les anciens
événements. Le retrait du consentement reste recevable après cet effacement
tant que le titulaire et le worker sont les mêmes. Si le choix enregistré est
illisible, le popup et la page de diagnostic affichent une case indéterminée.
Le retrait suspend les envois automatiques sans attendre la lecture de l’historique.

Une tentative qui expire avant le départ de la requête HTTP libère sa place
dans le quota horaire. Le délai de reprise reste applicable. Si une purge échoue,
la prochaine tentative de purge est reportée d’une minute, sans retarder les
échéances plus proches des autres rapports.

L'écriture de la file est attendue trois secondes. Passé ce délai, la commande échoue et
aucune autre écriture ne commence avant la réponse de celle-ci, qui ne peut donc pas
remplacer un état plus récent. Si elle aboutit plus tard, ce qu'elle a enregistré devient
l'état de la file et les envois reprennent.

Un rapport refusé par le serveur avec `401` attend une autre session de son compte, et
retient les rapports suivants de ce compte. L'état des envois (`fuzevpnDiagnosticDelivery`)
conserve une empreinte SHA-256 de chaque jeton refusé, quatre au plus, jamais le jeton
lui-même. Un worker qui démarre reconnaît ainsi un jeton déjà refusé et continue
d'attendre ; avec tout autre jeton, que le refus ne concernait pas, il reprend les envois.
Un état enregistré par une version antérieure indique qu'une session est requise sans dire
quel jeton a été refusé : une tentative avec le jeton courant le tranche, et son éventuel
refus est alors enregistré avec son empreinte. Ces empreintes sont gardées tant qu'un
rapport du compte est conservé ou que l'envoi automatique est actif. Elles disparaissent
ensuite avec le compte, une fois son quota horaire écoulé.

## Journal et rapports

Un worker démarre à la première requête après chaque pause et retrouve ce que le précédent
a laissé : ce n'est pas un événement. Un démarrage n'est donc inscrit dans l'historique que
si ce qu'il laisse diffère de ce que le démarrage précédent a laissé pour le même compte ;
ce dernier résultat est gardé pour la session du navigateur. La connexion d'un démarrage
est un événement à part.

Le journal de connexion reste dans la mémoire du worker : rien ne dirait au suivant à qui
appartiennent des traces relues, et il ne les montrerait donc jamais. Il ne coûte ni écriture
ni alarme, et aucune panne de stockage ne le concerne. Les traces que le worker a prises avant
de connaître son compte (la commande qui l'a réveillé) appartiennent à ce compte et sont
conservées ; un changement de compte ou un effacement les supprime. Une trace de plus de dix
minutes n'est plus comptée ni exportée. Elle quitte la mémoire à la lecture ou à l'écriture
suivante du journal, ou à l'arrêt du worker. Une page de diagnostic laissée ouverte garde le
dernier compteur reçu jusqu'à la publication ou à la demande suivante.

Les rapports terminés restent un jour pour leur accusé de réception sans occuper la file :
le plus ancien cède sa place à un rapport à envoyer, et seuls vingt rapports encore à
envoyer la remplissent. Une panne qui dure produit un seul rapport automatique tant que
celui-ci est conservé. Dans une liste reçue de l'API, une entrée illisible est écartée et
la liste est gardée ; deux entrées de même identifiant font toujours rejeter la réponse. Un
champ inconnu dans un accusé de réception est ignoré.

Un changement de titulaire réinitialise immédiatement les événements et les
incidents en mémoire. Les lectures lancées pour l’ancien compte ne peuvent plus
les rétablir. Chaque groupe de lectures natives du diagnostic dispose de deux secondes et
conserve les résultats déjà disponibles.

Si l’écriture du lot de brouillons échoue, le service tente une écriture plus
petite sous `fuzevpnDiagnosticDraftRecovery`, dans le même stockage de session.
Cette copie contient les brouillons absents du lot principal. Elle ne modifie
ni les consentements ni les envois. Au redémarrage, le service vérifie le
titulaire, la validité, l’âge et les quotas des deux lots. Il tient compte des
rapports déjà transmis avant de compter les places. Si les reçus nécessaires
à la fusion ne sont pas disponibles, les deux lots sont conservés.
La prochaine écriture complète efface la copie de secours dans la même opération.
Si les deux écritures échouent, le rapport reste marqué temporaire. Une lecture
déclenche un nouvel essai, en plus de la reprise planifiée.

Après la mise en file d’un envoi manuel, le service garde en mémoire les
identifiants du titulaire et du rapport jusqu’à l’écriture complète du lot
sans son brouillon. Une écriture déjà en cours ne confirme que les retraits
pris en compte au début de cette écriture. Avant de supprimer un reçu ou de
l’évincer quand la file est pleine, le service termine le nettoyage en attente.
Si le stockage échoue ou ne confirme pas le retrait en cinq secondes, le reçu
reste disponible. Une confirmation tardive ne supprime pas le reçu. Le prochain
essai peut alors aboutir sans renvoyer le rapport.

Après une panne de lecture du stockage de session, le service fusionne les
brouillons retrouvés avec ceux préparés depuis la panne avant de les enregistrer.
Si le lot retrouvé laisse trop peu de place, les brouillons excédentaires déjà
acceptés restent exportables en mémoire par leur titulaire jusqu’à leur retrait,
leur expiration ou l’arrêt du worker. Quand une suppression libère assez
de place, la même écriture enregistre le brouillon en attente.

Le résumé d’un nouveau brouillon porte `temporary: true` jusqu’à la confirmation
d’une écriture qui inclut ce brouillon. Une écriture antérieure ne peut pas le
confirmer. La page conserve l’export local après un refus d’écriture et indique
quand il faut exporter sans attendre. Si le contenu ne peut pas être lu,
la page propose de réessayer. Le code `draft_limit` désigne le quota de
brouillons, `queue_full` la saturation de la file d’envoi.

La page visible donne priorité aux notifications. Pendant une préparation ou
un envoi, elle vérifie l’état toutes les cinq secondes. Quand seules des
tentatives différées restent en attente, elle tient compte de l’échéance la
plus proche, avec une vérification de secours au plus tard après cinq minutes.
La page masquée suspend ces vérifications.

L’effacement explicite de l’historique vide aussitôt le journal de connexion et attend
jusqu’à cinq secondes l’écriture de l’historique. Faute de confirmation, `historyClearPending`
signale qu’il faut pouvoir réessayer même si les compteurs affichent zéro.
Ce signal tombe dès que la reprise planifiée ou une écriture tardive a vidé le stockage.
Une lecture automatique ne masque pas un refus de suppression. À réception du
refus, la page resélectionne le brouillon uniquement si le titulaire est confirmé
et si la liste contient encore ce rapport. Sinon, elle laisse la sélection vide
jusqu’au prochain choix explicite, même si le rapport réapparaît entre-temps.
L’export du journal expire au bout de quinze secondes et ignore une éventuelle
réponse tardive.

Le délai imposé par une réponse `429` à une mesure IP s’applique au fournisseur
et à la route concernés (connexion directe ou emplacement VPN). Il est plafonné
à dix minutes et mesuré avec une horloge monotone pour résister aux changements
d’heure. Le popup et les diagnostics partagent ce délai. La clé
`fuzevpnNetworkCooldowns` du stockage de session permet de le retrouver au
redémarrage du worker. Elle ne contient pas les résultats des mesures.

## Interface du popup

`src/ui/popup/popup.ts` garde le démarrage, l'échange avec le worker, l'ordre des états, la
vue principale et les réglages, dont la vérification de l'e-mail et le bloqueur de publicité.
Trois volets ont leur propre fichier, avec leurs variables : `locations.ts` pour les lieux,
`devices.ts` pour les appareils, `exclusions.ts` pour les sites exclus. `context.ts` porte ce
que tous lisent (état affiché, compte, langue, commande abandonnée) et qui ne change que par
ses fonctions. `elements.ts` lit une fois les éléments de la page ; `list-rows.ts` remplace
les lignes d'une liste sans perdre le focus clavier. Un volet n'importe ni `popup.ts` ni un
autre volet : il envoie ses commandes et fait afficher leur réponse par `request` et
`renderSnapshot` de `context.ts`, que `popup.ts` fournit au démarrage. Quand le compte change,
`popup.ts` appelle la fonction de chaque volet qui oublie ce qui tenait à l'ancien.

Le popup interroge le worker toutes les quelques secondes. À chaque réponse, il réévalue
l'affichage. Les fonctions de `src/ui/popup/dom.ts` évitent de réécrire un texte identique.
Le popup ne construit les lignes des listes de lieux, d'appareils et de sites exclus que
lorsque la liste correspondante est ouverte. Certaines mises à jour, comme l'écriture de l'attribut
`aria-busy` des boutons d'actualisation, peuvent avoir lieu même si sa valeur reste identique.

Un contrôle désactivé pendant sa propre action perd le focus clavier, que le navigateur
donne à la page. `setDisabled` le lui rend lorsqu'il est réactivé, sauf si le focus est
allé ailleurs entre-temps. Dans les listes reconstruites, le bouton qui retire un site exclu
est indisponible (`aria-disabled`) plutôt que désactivé : il garde le focus jusqu'à la
réponse, puis le focus passe au site suivant, à défaut au précédent, à défaut au champ
d'ajout. Les refus de suppression d'appareil sont gardés par appareil : chacun reste signalé
tant que son appareil est listé.

Tant que le worker n'a pas dit si un compte est connecté, le popup ne montre aucune des
deux vues. Après `BOOT_REVEAL_MS` il montre qu'il attend ; après `BOOT_FAILURE_MS` sans
réponse, ou si la première lecture échoue, il montre l'échec et un bouton « Réessayer » qui
relit l'état, sans l'accueil ni le formulaire de connexion : rien ne dit alors que personne
n'est connecté. Après un échec de communication, ce bouton relit toujours l'état avant de
demander quoi que ce soit au worker.

Un changement de langue ne confirme jamais le compte. L’actualisation initiale
reste due après un échec de communication ou une publication sans profil pendant
la lecture initiale. À la reprise, elle ne part qu’une fois, si le compte est
présent et qu’aucune opération prioritaire ne l’empêche.

L’état du compte et de la protection s’affiche immédiatement avec les traductions
disponibles. Le chargement du catalogue dispose de 1,5 seconde. Si une connexion
web exige de couper la protection, un clic pendant la traduction de l’avertissement
est ignoré. Une nouvelle action est nécessaire après l’affichage de la traduction
ou la confirmation du texte de repli.

Un navigateur donne au popup 600 px au plus, et moins sur un écran bas ou, dans Chrome et
Edge, avec un zoom. Rien ne l'indique à la page : elle constate que sa fenêtre a cessé de
grandir sous son contenu, et resserre sa mise en page à cette hauteur (`PopupFitter`),
jusqu'au prochain changement de zoom ou d'écran. La hauteur que le popup garde d'une vue à
l'autre (540 px) se réduit alors à celle de la fenêtre (`--popup-window`, posée sur la racine),
sans quoi la page défilerait même presque vide. Les deux derniers niveaux réduisent encore le dessin et les
marges, puis retirent l'accueil de la page de connexion ; les messages et les actions restent.
Une limite apprise n'est abaissée que pour une fenêtre nettement plus courte : sous certains
zooms, Firefox donne un instant à la fenêtre un ou deux centièmes de moins qu'à la page. L'ajustement est fait dès que le contenu
change, avant que le navigateur ne le mette en page. L'observateur de taille, qui voit le
reste (une police qui se charge), ne fait que demander un ajustement avant l'image
suivante : un observateur qui redimensionne ce qu'il observe est signalé par le navigateur
parmi les erreurs de l'extension. Un attribut réécrit à la valeur qu'il avait ne demande
pas d'ajustement (`mayChangeHeight`) : la page en écrit à chaque interrogation, et
l'ajustement retirerait puis remettrait son niveau à chaque fois. Un volet marqué
`data-fit-apart`, que le lecteur ouvre lui-même, n'est pas compté dans la hauteur à
ajuster (`openedHeight`) : l'ouvrir ne resserre rien d'autre, et la page défile s'il le
faut. L'ajustement mesure la page aussitôt après avoir changé son niveau : aucune transition ne
doit donc porter sur une propriété qui change une taille, même très brève. Quand le système
demande moins d'animations, la feuille de style n'en laisse aucune.

Un navigateur ne laisse qu'une extension régler son proxy. Lorsqu'une autre le tient
(`proxy_controlled_by_extension`), réessayer échoue tant que l'autre extension est active.
Le panneau de reprise dit alors ce qui se passe et quoi faire : désactiver ou supprimer
l'autre extension, et FuzeVPN reprend seul la protection, ou sélectionner « Déconnecter »,
nommé par le libellé que ce bouton porte dans la langue affichée, pour la garder. Ce texte
remplace celui du panneau et le bandeau d'erreur, qui le répéterait en moins de mots et ne
revient pas non plus pendant l'arrêt qui suit. Si aucune protection n'est demandée, l'autre
extension ne retient qu'une modification interrompue des sites exclus : l'aide parle de cette
modification, sans promettre de protection. Un volet « Pourquoi je vois ça maintenant ? »,
fermé par défaut, ajoute que l'autre extension vient le plus souvent d'être installée, activée
ou mise à jour ; il se referme avec l'avertissement.

Sans la coupure automatique, l'infobulle du bouton dit que la navigation n'est pas bloquée tant
que la protection demandée n'est pas établie, après un échec comme pendant l'attente qui précède
une reprise. Le popup dit alors la même chose.

L'écriture arabe lie ses lettres : dans ces langues (arabe, persan, ourdou, pachto), les
titres et les étiquettes gardent l'espacement du texte.

## Bloqueur de publicité

Le bloqueur de publicité est un choix du compte, que le service applique lui-même :
l'extension ne filtre rien et ne tient aucune liste. Ce choix a deux parties, l'interrupteur
et le niveau (`light`, `medium` ou `hard`). L'extension le lit
(`GET /v1/me/dns-filter/profile`) à chaque ouverture des réglages, car un autre appareil du
compte peut l'avoir changé, et l'enregistre par `PUT /v1/me/dns-filter/profile`, dont le
corps est le choix entier (`{"ad_blocking": true, "level": "light"}`). L'utilisateur ne
change qu'une partie à la fois : le worker relit donc le choix juste avant de l'écrire, et
renvoie l'autre partie telle que le service la tient. Si cette lecture échoue, rien n'est
écrit. Rien n'est demandé à la connexion, à l'ouverture du popup ni au démarrage. Le choix n'est pas stocké dans le navigateur : le worker le garde
en mémoire dans l'état publié (`adBlocking`), inconnu tant qu'il n'a pas été lu, et
l'oublie à la déconnexion. Il n'est jamais montré pour un autre compte que celui pour
lequel il a été lu.

Lectures et changements partent l'un après l'autre, dans l'ordre demandé : une lecture qui
doublerait un changement montrerait le choix qu'il remplace. Un échec ne concerne que ce
réglage : il est rendu à l'appelant, sans toucher à l'état ni à l'erreur de la connexion ;
seul un identifiant refusé suit le traitement commun des requêtes de compte. Le popup
montre le choix demandé tant que sa requête est en route, puis ce que le service répond.
Une note à côté du réglage dit quand le service a coupé le bloqueur pour tous
(`available: false`, le choix restant modifiable) ou quand la dernière lecture ou le
dernier changement a échoué. Sans compte, la ligne n'est pas affichée.

La ligne du niveau n'est montrée que lorsque le bloqueur est allumé. Elle ouvre un dialogue
où chaque niveau dit ce qu'il coûte : les plus stricts peuvent gêner certains sites. Un clic
enregistre aussitôt. Les options restent utilisables pendant l'envoi, car une option
désactivée ferait perdre le focus au clavier ; chaque choix part aussitôt vers le worker,
car le popup peut se fermer à tout moment. Les flèches passent par chaque niveau : le worker
laisse de côté celui qu'un choix plus récent a remplacé avant son écriture. Le dialogue porte la même
note que la ligne, se ferme si le bloqueur est éteint depuis un autre appareil, et rend la
main aux réglages, qui relisent le choix après un échec. Les sites exclus ne réparent pas un
site gêné par le bloqueur, dont les contenus d'autres domaines restent filtrés : le conseil
affiché est donc de revenir au niveau le plus léger.

## Choix délibérés

Les réglages du proxy et l'accès aux fenêtres privées sont relus au navigateur à chaque
vérification, sans cache : une vérification de sécurité ne repose pas sur une réponse
antérieure. Les règles de blocage sont réécrites en entier à chaque changement : la
plateforme les remplace en une opération, ce qu'une modification partielle ne garantit
pas. Une publication d'état identique est toujours envoyée aux pages : son numéro de
version ordonne les messages, et une page a pu recevoir entre-temps une réponse plus
ancienne. Le bouton de la barre d'outils, lui, ne reçoit son icône et son titre que
lorsqu'ils changent.

La liste des suffixes publics est indexée à la première validation d'un site, et non à
chaque démarrage. Un site enregistré ne demande que le dernier label de chaque règle ; les
règles entières ne sont indexées que pour un site nouveau. La source non modifiée de la
liste reste livrée avec l'extension, avec sa licence : c'est la forme source des règles
dérivées embarquées (MPL-2.0). Les drapeaux sont ceux de `flag-icons`, copiés sans
modification.

## Contrats du serveur

Le serveur reçoit les contrats existants. Les diagnostics gardent notamment les champs
historiques `platform: "chrome_extension"` et `chrome`, même sur Firefox. Firefox envoie
`browser_name: "unknown"` et sa version numérique réelle ; aucun nouveau format serveur
n'est introduit.

## Responsabilités des dossiers

`src` contient la logique commune, l'interface et les adaptateurs ; `assets` contient
les ressources embarquées ; `manifests` définit les trois cibles. `scripts` et `tests`
assurent la construction et la validation ; `docs` décrit l'architecture, l'installation,
les tests et les licences tierces. Les sorties `dist`, `releases`, `audit/local` et les
dépendances installées sont exclues de Git. Les documents internes et les renseignements
confidentiels restent hors du dépôt. Les archives sources utilisent une sélection explicite
des fichiers publics ; une extraction neuve doit reproduire les trois distributions.
