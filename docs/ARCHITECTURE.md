# Architecture de la base commune

La version 1.1.12 possède un seul contrôleur (`src/core/background/state-machine.ts`),
un seul modèle d'état, une interface popup et assistance partagée, ainsi que soixante-dix
catalogues dans `assets/_locales`. Le projet contient toutes les sources et ressources
nécessaires aux trois constructions.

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
Si le worker a redémarré et refuse la fermeture de session du même titulaire,
les réglages restent ouverts pour permettre une nouvelle tentative. L’arrêt
explicite du VPN reste disponible sans contexte.

Pendant la déconnexion du compte, le premier état de fermeture peut encore porter
le profil sortant. Le popup évite alors de relire son réglage de blocage publicitaire.
Un simple arrêt du VPN conserve le compte et permet cette lecture. Les arrêts
simultanés partagent le résultat du nettoyage local. Un refus de profil tardif
ne peut plus remplacer cet arrêt par une reprise de la protection.

La page Diagnostic envoie `workerId` et `accountEpoch` de la vue confirmée pour
`diagnostics_run`. Un changement de service ou de titulaire impose de relire
l’état avant une nouvelle collecte. Si les brouillons sont momentanément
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

Une transaction déjà interrompue (version antérieure, permission retirée en cours de route,
réglage WebRTC tenu par une autre extension) garde sa garde, comme avant ; une déconnexion
explicite la relâche. Elle n'exige plus la route bloquante, puisqu'elle se termine sans rien
router : la garde des requêtes seule confine le navigateur pendant que le dernier choix
appliqué est restauré, à condition qu'aucune route de l'extension ne subsiste avec une autre
politique. Si l'autorisation de trafic ne peut pas être retirée, si cette garde ne peut pas
être posée, si le contrôle du proxy ne peut pas être lu, ou si une route de l'extension reste
non vérifiée, la déconnexion échoue comme auparavant : le proxy est déjà retiré, la garde et
le journal en attente restent.

Les lectures préalables des réglages natifs et des règles d’exclusion ont une
échéance. Son dépassement interrompt la validation et libère la commande d’arrêt.
Lorsque le VPN est arrêté, le contrôleur confirme l’enregistrement de
`fuzevpnTemporaryGuard` avant de poser une garde temporaire. Il retire le marqueur
après avoir libéré la garde. Un redémarrage entre la validation de la préférence
et cette libération permet de terminer le nettoyage en gardant le VPN à l’arrêt.

## Arrêt et reprise

`runStop` donne la priorité à l’arrêt explicite du VPN et à la déconnexion du
compte pendant leur nettoyage local. Les changements de permission et les réglages
de protection attendent cette étape, puis réévaluent l’état obtenu sans attendre
la révocation distante du compte. Une erreur de nettoyage conserve le choix
d’arrêt. Si le serveur a déjà refusé le compte, le nettoyage termine aussi le
retrait du profil invalidé.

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
pour que des installations coupées ensemble ne reviennent pas ensemble. La cause d'une
reprise en attente (`retryCause`) est conservée avec son échéance : elle reste affichée
après un redémarrage du worker, et tant que la protection est demandée sans être établie,
un changement de préférence ou d'emplacement ne l'efface pas.

Sur Firefox, la décision de route d'une requête est lue une fois pour les requêtes qui
arrivent ensemble et gardée une seconde au plus, tant que rien de ce qui la fonde n'a
changé. Une requête à cheval sur un changement d'état est décidée à nouveau sur l'état
courant, trois fois au plus, au lieu d'être annulée. Accorder une permission relance la
connexion demandée, comme sur Chromium ; le seul consentement aux données ne relance rien.

L'expiration d'une session n'est pas une tentative échouée. Lorsque la protection reste
demandée, la reconnexion est faite aussitôt, après le retrait de la session expirée et la
pose de la garde, sans attendre le premier délai de reprise ni l'entamer. Son alarme reste
posée pour un worker qui s'arrêterait avant. Si cette reconnexion échoue, les délais
habituels s'appliquent. Une création sans réponse, un blocage de capacité ou un délai
imposé par le serveur gardent leur propre échéance. Si la session expire pendant
la restauration, le contrôleur la retire lui-même et confie la reconnexion à la
fin du démarrage, sous réserve d’une demande d’arrêt plus récente.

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

`fuzevpnSecurityState` peut aussi porter trois champs facultatifs liés aux reprises :
`retryCause`, `backoffLevel` (le palier atteint) et `connectedSince` (le début de la
connexion en cours). Une version antérieure les ignore ; absents, le palier repart du
nombre de tentatives, comme avant. Une session de compte en échec de renouvellement porte
un champ facultatif `failures` : le délai entre deux tentatives continue de croître d'un
worker au suivant.

Deux ajouts restent compatibles avec les données existantes. `fuzevpnSecurityState` peut
porter un champ facultatif `suspensionCause` (abonnement, vérification de l'e-mail ou
limite d'appareils) : la cause d'une protection suspendue reste affichée après un
redémarrage du worker. Outre les modifications d’exclusions hors connexion, la
clé `fuzevpnTemporaryGuard` identifie une garde temporaire posée face à des données
illisibles au démarrage. Sa clé distincte permet de conserver cette information
sans réécrire le compte ni l’état de sécurité illisibles.

`fuzevpnSecurityState` peut aussi porter un champ facultatif `proxyCreationUncertainUntil` :
l'heure à laquelle une création de session restée sans réponse cesse de suspendre les
reprises automatiques, soit `PROXY_CREATION_UNCERTAINTY_MS` après son envoi. Cette durée
doit couvrir la durée de vie d'une session proxy : passé ce délai, la session que la demande
a pu créer a expiré et la reconnexion reprend seule. Avant ce délai, rien n'est rejoué. Un
marqueur enregistré sans ce champ, par une version antérieure ou après un refus qui suspend
les reprises pour sa propre cause, suspend jusqu'à son règlement, comme auparavant. Si la
fin de la suspension ne peut pas être enregistrée à l'alarme, une nouvelle alarme est posée
`REFRESH_RETRY_MS` plus tard.

Cette heure et celle du marqueur ci-dessous sont des heures de l'horloge du système. Une
heure lue au démarrage à plus de `PROXY_CREATION_UNCERTAINTY_MS` dans le futur a été écrite
par une horloge reculée depuis : elle est ramenée à cette durée à partir de maintenant,
puisqu'aucune session ne vit plus longtemps. Une horloge avancée depuis ne se distingue pas
du temps écoulé : l'échéance tombe alors plus tôt.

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
avec l’état de sécurité, reste indépendant de cette remise à zéro.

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
précédent : une lecture de l'API au démarrage.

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

Un rapport refusé par le serveur avec `401` attend une autre session de son compte, et
retient les rapports suivants de ce compte. L'état des envois (`fuzevpnDiagnosticDelivery`)
conserve une empreinte SHA-256 de chaque jeton refusé, quatre au plus, jamais le jeton
lui-même. Un worker qui démarre reconnaît ainsi un jeton déjà refusé et continue
d'attendre ; avec tout autre jeton, que le refus ne concernait pas, il reprend les envois.
Un état enregistré par une version antérieure indique qu'une session est requise sans dire
quel jeton a été refusé : une tentative avec le jeton courant le tranche, et son éventuel
refus est alors enregistré avec son empreinte.

## Journal et rapports

Un worker démarre à la première requête après chaque pause et retrouve ce que le précédent
a laissé : ce n'est pas un événement. Un démarrage n'est donc inscrit dans l'historique que
si ce qu'il laisse diffère de ce que le démarrage précédent a laissé pour le même compte ;
ce dernier résultat est gardé pour la session du navigateur. La connexion d'un démarrage
est un événement à part. Les traces que le worker a écrites avant de connaître son compte
(la commande qui l'a réveillé) sont conservées quand ce compte est celui du journal.

Les rapports terminés restent un jour pour leur accusé de réception sans occuper la file :
le plus ancien cède sa place à un rapport à envoyer, et seuls vingt rapports encore à
envoyer la remplissent. Une panne qui dure produit un seul rapport automatique tant que
celui-ci est conservé. Dans une liste reçue de l'API, une entrée illisible est écartée et
la liste est gardée ; deux entrées de même identifiant font toujours rejeter la réponse. Un
champ inconnu dans un accusé de réception est ignoré.

Un changement de titulaire réinitialise immédiatement les événements et les
incidents en mémoire. Les lectures lancées pour l’ancien compte ne peuvent plus
les rétablir. La restauration du journal de connexion est limitée à une seconde.
Chaque groupe de lectures natives du diagnostic dispose de deux secondes et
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

L’effacement explicite de l’historique attend jusqu’à cinq secondes la confirmation
des écritures des deux journaux. Faute de confirmation, `historyClearPending`
signale qu’il faut pouvoir réessayer même si les compteurs affichent zéro.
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

Le popup redessine tout son état à chaque réponse du worker, qu'il interroge toutes les
quelques secondes. Ses écritures passent par `src/ui/popup/dom.ts` : un texte n'est écrit
que s'il change, et un contenu construit n'est remplacé que si ce qu'il montre change. Une
réponse qui ne change rien n'écrit donc rien dans la page : les lecteurs d'écran ne relisent
pas les zones annoncées, et le navigateur ne refait pas la mise en page.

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

Un navigateur donne au popup 600 px au plus, et moins lorsque la page est zoomée ou
l'écran petit. Rien ne l'indique à la page : elle constate que sa fenêtre a cessé de
grandir sous son contenu, et resserre sa mise en page à cette hauteur (`PopupFitter`),
jusqu'au prochain changement de zoom ou d'écran. L'ajustement est fait dès que le contenu
change, avant que le navigateur ne le mette en page. L'observateur de taille, qui voit le
reste (une police qui se charge), ne fait que demander un ajustement avant l'image
suivante : un observateur qui redimensionne ce qu'il observe est signalé par le navigateur
parmi les erreurs de l'extension. Un attribut réécrit à la valeur qu'il avait ne demande
pas d'ajustement (`mayChangeHeight`) : la page en écrit à chaque interrogation, et
l'ajustement retirerait puis remettrait son niveau à chaque fois. Un volet marqué
`data-fit-apart`, que le lecteur ouvre lui-même, n'est pas compté dans la hauteur à
ajuster (`openedHeight`) : l'ouvrir ne resserre rien d'autre, et la page défile s'il le
faut.

Un navigateur ne laisse qu'une extension régler son proxy. Lorsqu'une autre le tient
(`proxy_controlled_by_extension`), FuzeVPN ne peut rien reprendre de lui-même, et
réessayer échoue tant que l'autre extension est active. Le panneau de reprise dit alors ce
qui se passe et quoi faire : désactiver ou supprimer l'autre extension, puis sélectionner
« Réessayer », nommé par le libellé que ce bouton porte dans la langue affichée. Ce texte
remplace celui du panneau et le bandeau d'erreur, qui le répéterait en moins de mots. Un
volet « Pourquoi je vois ça maintenant ? », fermé par défaut, ajoute que l'autre extension
vient le plus souvent d'être installée, activée ou mise à jour ; il se referme avec
l'avertissement. Rien n'est reconnecté sans la demande de l'utilisateur.

L'écriture arabe lie ses lettres : dans ces langues (arabe, persan, ourdou, pachto), les
titres et les étiquettes gardent l'espacement du texte.

## Bloqueur de publicité

Le bloqueur de publicité est un choix du compte, que le service applique lui-même :
l'extension ne filtre rien et ne tient aucune liste. Elle lit ce choix
(`GET /v1/me/dns-filter`) à chaque ouverture des réglages, car un autre appareil du compte
peut l'avoir changé, et l'enregistre par `PUT /v1/me/dns-filter`, dont le corps est le
choix entier (`{"ad_blocking": true}`). Rien n'est demandé à la connexion, à l'ouverture
du popup ni au démarrage. Le choix n'est pas stocké dans le navigateur : le worker le garde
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
chaque démarrage. Sa source non modifiée reste livrée avec l'extension, avec sa licence :
c'est la forme source des règles dérivées embarquées (MPL-2.0). Les drapeaux sont ceux de
`flag-icons`, copiés sans modification.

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
