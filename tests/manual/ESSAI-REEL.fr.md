# Essai réel de la 1.1.19 avec un vrai compte

À faire une fois avant l'envoi aux boutiques, sous Windows avec Chrome, puis avec Firefox.
Prévoir environ 30 minutes de présence sur 2 h 30, puis une nuit. Rien ne part aux boutiques
tant que les étapes a à h ne sont pas réussies.

## Règle d'arrêt

**Si le témoin devient rouge, arrêter tout et ne rien envoyer.**

1. Dans FuzeVPN : **Réglages**, puis **Diagnostic**, puis **Exporter le journal de connexion**.
   Le faire tout de suite : ce journal ne garde que 10 minutes.
2. Dans le témoin : **Exporter le journal**.
3. Noter l'étape en cours et l'heure.

Pour tout autre échec, noter l'heure et l'écran, puis rejouer l'étape une fois. Deux échecs de
suite comptent comme un échec.

## Le témoin d'adresse

[`address-witness.html`](address-witness.html) s'ouvre depuis le disque, par un double-clic ou en le
glissant dans le navigateur. Il demande toutes les 2 secondes quelle adresse un service voit, et
devient rouge si c'est celle de la maison alors que la protection est demandée.

- Il ne contrôle que l'adresse IPv4 vue par ce service. Il ne contrôle ni l'IPv6, ni le DNS, ni
  les autres applications.
- **Cocher** « Protection demandée » dès que FuzeVPN affiche « Protégé dans ce navigateur ».
- **Décocher** juste avant de cliquer sur « Déconnecter ». À l'étape a, garder la case cochée
  jusqu'à ce que le témoin ait vu les deux adresses. La décocher pour le remplacement de
  l'extension et la recocher dès le retour de la protection.
- « Pas de réponse » est normal quand Internet est coupé ou quand FuzeVPN bloque la navigation.
- Un trou dans le journal signale une veille ou une fenêtre cachée : rien n'a été contrôlé
  pendant ce temps.

## Préparation (5 minutes)

Partir de la version que vos clients utilisent aujourd'hui. Cette fiche suppose la 1.1.11.

- [ ] Créer un nouveau profil Chrome et l'utiliser seul pendant l'essai.
- [ ] Dans les paramètres de Chrome, **Au démarrage**, choisir « Reprendre où vous avez arrêté ».
- [ ] Extraire `fuzevpn-chrome-v1.1.11.zip` dans un dossier.
- [ ] Dans `chrome://extensions`, activer le **Mode développeur**, puis charger ce dossier avec
      **Charger l'extension non empaquetée**.
- [ ] Ouvrir le témoin seul dans sa fenêtre, à côté des autres, toujours visible.
- [ ] VPN coupé, choisir **Prendre l'adresse vue**. C'est l'adresse de la maison.
- [ ] Dans FuzeVPN, laisser **Kill switch** activé et la liste **Sites exclus** vide.
- [ ] Ouvrir deux ou trois sites habituels dans une autre fenêtre.

## Étapes avec Chrome

### a. Mise à jour (5 minutes)

- [ ] Se connecter au compte, puis **Protéger le navigateur**. Cocher la case du témoin.
- [ ] Attendre que le témoin affiche une autre adresse. Il a maintenant vu les deux adresses.
      Sinon, arrêter : un témoin muet ne prouve rien.
- [ ] **Décocher la case.** L'extension s'arrête pendant son remplacement : l'adresse de la maison
      peut alors apparaître quelques secondes.
- [ ] Vider le dossier de l'extension et y extraire `fuzevpn-chrome-v1.1.19.zip`. Garder le même
      dossier. Dans `chrome://extensions`, recharger FuzeVPN et vérifier qu'il indique 1.1.19.

**Attendu :** le compte est toujours ouvert et « Protégé dans ce navigateur » revient sans clic.
Cocher de nouveau la case.

### b. Changement de lieu (2 minutes)

- [ ] Changer de pays deux fois.

**Attendu :** l'adresse change, et n'est jamais celle de la maison.

### c. Fermeture et redémarrage (8 minutes)

- [ ] Fermer toutes les fenêtres de Chrome, attendre 1 minute, puis rouvrir Chrome.
- [ ] Redémarrer l'ordinateur, puis rouvrir Chrome.

**Attendu, les deux fois :** le témoin et les sites se rouvrent, l'adresse de la maison n'apparaît
jamais et « Protégé dans ce navigateur » revient sans clic.

### d. Coupure d'Internet (4 minutes)

- [ ] Couper le Wi-Fi ou débrancher le câble **sur l'ordinateur** pendant 2 minutes, puis le
      remettre. Ne pas redémarrer la box : l'adresse de la maison pourrait changer.

**Attendu :** la protection revient sans clic.

### e. Veille courte (2 minutes de présence)

- [ ] Mettre l'ordinateur en veille pendant 15 minutes, puis le réveiller.

**Attendu :** « Protégé dans ce navigateur » sans clic, en une minute environ.

### f. Usage normal (2 minutes de présence)

- [ ] Utiliser ce navigateur 70 minutes, sans mise en veille.
- [ ] Dans `chrome://settings/appearance`, mettre « Zoom sur la page » à 125 % et rouvrir le popup.
      Remettre ensuite le zoom habituel.

**Attendu :** toujours protégé, compte toujours ouvert. À 125 %, le popup tient en entier,
sans défiler.

### g. Arrêt et nouvelle connexion (3 minutes)

- [ ] Décocher la case, puis cliquer sur **Déconnecter**. Attendre 10 secondes, puis vérifier que le
      témoin affiche la même adresse de la maison qu'au départ. Si elle a changé, choisir
      **Prendre l'adresse vue** : le témoin relit alors tout le journal avec cette adresse.
- [ ] Dans **Réglages**, choisir **Se déconnecter du compte**, puis se connecter à nouveau avec la
      1.1.19.

**Attendu :** l'adresse de la maison revient après « Déconnecter » et la navigation marche. La
nouvelle connexion au compte réussit.

### h. Une nuit de veille (1 minute de présence)

- [ ] **Protéger le navigateur**, cocher la case, puis mettre l'ordinateur en veille toute la nuit.
- [ ] Le matin, le réveiller et regarder le témoin.

**Attendu :** aucune alarme, et « Protégé dans ce navigateur » sans clic.

### Fin

- [ ] Si FuzeVPN est encore protégé, décocher la case et cliquer sur **Déconnecter**. Vérifier
      ensuite l'adresse de la maison comme à l'étape g. Si elle a changé pendant la nuit, le
      témoin ne pouvait pas donner l'alarme avant.
- [ ] Exporter le journal du témoin et le garder avec le résultat de l'essai.
- [ ] Dans **Gérer les appareils**, supprimer l'appareil d'essai.
- [ ] Supprimer le profil Chrome.

## Seconde extension VPN (10 minutes)

À faire avant la fin, dans le même profil, avec une autre extension VPN ou proxy de confiance.
Laisser la case du témoin cochée.

- [ ] FuzeVPN protégé, installer l'autre extension et la mettre en marche.
      **Attendu :** FuzeVPN dit qu'une autre extension gère déjà la connexion du navigateur, et
      ne se dit plus protégé. L'adresse de la maison n'apparaît jamais.
- [ ] Désactiver l'autre extension dans `chrome://extensions`.
      **Attendu :** « Protégé dans ce navigateur » revient sans clic en quelques secondes.
- [ ] La réactiver, la remettre en marche, attendre une minute, puis la désactiver.
      **Attendu :** les mêmes résultats, mais le retour prend cette fois environ 30 secondes
      (40 au plus).
- [ ] La réactiver, décocher la case, cliquer sur **Déconnecter** dans FuzeVPN, puis désactiver
      l'autre extension.
      **Attendu :** FuzeVPN reste déconnecté et la navigation marche.
- [ ] Supprimer l'autre extension.

## Niveaux du bloqueur de publicité (3 minutes)

À faire avant la fin, dans le même profil, FuzeVPN protégé.

- [ ] Dans **Réglages**, allumer **Bloqueur de publicité**, puis ouvrir **Niveau de blocage**.
      **Attendu :** « Léger » est choisi si le niveau n'a jamais été changé pour ce compte.
- [ ] Choisir **Strict**, fermer le menu, fermer le popup, puis rouvrir les réglages.
      **Attendu :** la ligne indique « Strict », sans message d'erreur.
- [ ] Si une autre application FuzeVPN connaît déjà les niveaux, l'ouvrir avec le même compte.
      **Attendu :** elle indique aussi « Strict ».
- [ ] Revenir à **Léger**, puis recharger un site habituel.
      **Attendu :** le site s'affiche normalement et FuzeVPN reste protégé.

## Firefox (10 minutes de présence)

Obligatoire avant l'envoi à Mozilla. Garder Firefox ouvert du début à la fin : l'extension chargée
pour un essai disparaît à sa fermeture, qui ne peut donc pas être essayée ainsi.

- [ ] Charger la 1.1.19 comme l'explique
      [le guide d'installation](../../docs/INSTALLATION.fr.md), autorisation des fenêtres privées
      comprise.
- [ ] Ouvrir le témoin, puis choisir **Prendre l'adresse vue**, VPN coupé.
- [ ] Se connecter au compte, **Protéger le navigateur**, puis cocher la case.
      **Attendu :** une autre adresse que celle de la maison.
- [ ] Mettre l'ordinateur en veille pendant 15 minutes, puis le réveiller.
      **Attendu :** « Protégé dans ce navigateur » sans clic, en une minute environ.
- [ ] Utiliser Firefox 70 minutes, sans mise en veille.
      **Attendu :** toujours protégé, compte toujours ouvert.
- [ ] Décocher la case, puis **Déconnecter**. Vérifier l'adresse de la maison comme à l'étape g.
      **Attendu :** elle revient, sans alarme, et la navigation marche.

## Facultatif : Mac

Si une machine est disponible, refaire les étapes b, d, e et g avec Chrome. Cet essai ne retarde pas
l'envoi.

## Facultatif : heure de l'ordinateur décalée de 3 heures

**À faire seulement dans une machine virtuelle.** Changer l'heure d'un ordinateur qui travaille peut
perturber ses autres programmes. Dans la machine virtuelle, installer Chrome 153
ou plus récent (`chrome://settings/help` donne sa version), charger la 1.1.19 et ouvrir le témoin
comme dans la préparation. Couper la synchronisation de l'heure avec l'ordinateur
hôte, puis désactiver le réglage automatique de l'heure dans Windows.

Pour chaque sens, **3 heures en avance** puis **3 heures en retard** :

- [ ] FuzeVPN protégé et case cochée, décaler l'heure, puis naviguer 15 minutes.
- [ ] Fermer et rouvrir Chrome, l'heure toujours décalée.
- [ ] Remettre la bonne heure, puis naviguer 15 minutes.

**Attendu :** l'adresse de la maison n'apparaît jamais. Après une courte attente, « Protégé dans ce
navigateur » revient sans clic, avant et après la remise à l'heure. Après une longue pause sans
ouvrir de page, la première peut demander à être rechargée une fois. Noter toute coupure répétée,
par exemple toutes les dix minutes, et tout clic nécessaire.

Le témoin note chaque changement d'heure. Son journal suit l'horloge de l'ordinateur : ses heures se
décalent donc avec elle.

## Résultat

| Partie                  | Date | Réussi (oui ou non) | Remarque |
| ----------------------- | ---- | ------------------- | -------- |
| Chrome, étapes a à h    |      |                     |          |
| Seconde extension VPN   |      |                     |          |
| Niveaux du bloqueur     |      |                     |          |
| Firefox                 |      |                     |          |
| Mac (facultatif)        |      |                     |          |
| Heure ±3 h (facultatif) |      |                     |          |
