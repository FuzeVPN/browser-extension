# Installer FuzeVPN 1.1.20 localement

Depuis les sources, utiliser Node.js 24 et lancer `npm ci`, puis `npm run build`.
Les [instructions de construction](../BUILDING.md) détaillent les prérequis.
Pour utiliser un paquet déjà compilé, extraire le ZIP correspondant au navigateur.
Le dossier à charger doit contenir `manifest.json` à sa racine.

| Navigateur | Dossier après compilation | Archive pour un essai local   |
| ---------- | ------------------------- | ----------------------------- |
| Chrome     | `dist/chrome`             | `fuzevpn-chrome-v1.1.20.zip`  |
| Edge       | `dist/edge`               | `fuzevpn-edge-v1.1.20.zip`    |
| Firefox    | `dist/firefox`            | `fuzevpn-firefox-v1.1.20.zip` |

Réserver le paquet `-store.zip` au dépôt sur Edge Add-ons. L’archive `-sources.zip`
contient le projet à compiler. Les paquets locaux ne sont pas signés.

## Firefox de bureau, version 140 minimum

1. Ouvrir `about:debugging`, choisir **Ce Firefox**, puis **Charger un module complémentaire temporaire**.
2. Sélectionner `dist/firefox/manifest.json` ou le manifeste du ZIP extrait.
3. Dans `about:addons` → **FuzeVPN**, autoriser l'exécution dans les fenêtres privées.
4. Accorder l'accès aux sites demandé, puis utiliser **Se connecter à FuzeVPN** dans la fenêtre de l’extension.

Firefox exige l'autorisation des fenêtres privées pour modifier ses paramètres proxy,
même lorsqu'on utilise une fenêtre normale. L'extension signale les permissions manquantes
avant la connexion. Le chargement temporaire est perdu au redémarrage de Firefox et doit
être renouvelé. Un ZIP non signé ne s'installe pas comme un module permanent dans Firefox
standard. Une installation permanente nécessite un paquet signé par Mozilla.

La création et l’export local d’un diagnostic restent disponibles sans autoriser
son envoi. Un envoi nécessite votre accord dans l’interface et l’autorisation
native de Firefox. Le VPN fonctionne aussi lorsque vous refusez cet envoi.

## Google Chrome et Microsoft Edge, version Chromium 116 minimum

1. Ouvrir `chrome://extensions` ou `edge://extensions` et activer **Mode développeur**.
2. Choisir **Charger l'extension non empaquetée**.
3. Sélectionner respectivement `dist/chrome` ou `dist/edge`, ou le ZIP correspondant extrait.
4. Ouvrir la fenêtre de l’extension et choisir **Se connecter à FuzeVPN**.

Les manifestes fixent les identités Chrome `jpapficcimnolfmdjbcfpdpfjljjaofb` et Edge
`mghdgfihlgpgnmpnacedchgbkgmbkchn`. Chaque identité possède son propre stockage et
nécessite sa propre connexion.

Pour passer à une nouvelle version, remplacer le contenu du même dossier, puis choisir
**Actualiser** sur la carte de FuzeVPN dans `chrome://extensions` ou `edge://extensions`. Ne pas
se contenter de redémarrer le navigateur : il peut afficher le nouveau numéro et continuer
d'exécuter l'ancien programme. Le compte et les réglages sont conservés.

## Connexion et périmètre

Le bouton ouvre l'espace client à `https://app.fuzevpn.com/extension/connect` via
l'identité native du navigateur. Le code unique et PKCE sont échangés avec
`https://api.fuzevpn.com`. La protection concerne le trafic Web de ce navigateur
selon le proxy et les exclusions choisis. Les autres applications restent hors de ce périmètre.

Si le bouton indique **Déconnecter et se connecter**, continuer arrête la protection
du navigateur pendant l’authentification. Vérifier l’avertissement avant de confirmer.

## Utilisation et reprise

**Déconnecter** arrête le VPN et conserve le compte ouvert. Pour quitter aussi le
compte, ouvrir **Réglages** puis choisir **Se déconnecter du compte**. L’extension
indique séparément si le service a confirmé la révocation des sessions distantes.

| Situation                                                                         | Action conseillée                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Le compte ou le résultat d’une commande reste incertain                           | Choisir **Réessayer** si le bouton apparaît. Vérifier le compte et l’état affichés avant de répéter l’action.                                                                                                |
| Le changement de lieu échoue                                                      | Vérifier le lieu actif et le mode de sélection. Si le serveur impose un délai, attendre son expiration. Arrêter le VPN annule la reprise automatique et conserve le délai du compte.                         |
| Le quota est indisponible ou la suppression d’un appareil reste à confirmer       | Choisir **Actualiser les appareils** et vérifier la liste avant toute nouvelle suppression.                                                                                                                  |
| L’adresse IP ne s’affiche plus                                                    | Consulter l’état de protection. La mesure de l’adresse peut échouer pendant que le VPN reste connecté. Avant la version 123 de Chrome ou d’Edge, elle n’apparaît qu’après l’ouverture d’une page.            |
| Une suppression de rapport échoue                                                 | Vérifier le brouillon sélectionné. Si la sélection est vide, choisir à nouveau le rapport voulu avant de réessayer. Pour conserver une copie, choisir **Exporter le rapport** avant de fermer le navigateur. |
| Un rapport est temporaire                                                         | Exporter immédiatement le rapport. Tant que le navigateur n’a pas confirmé son enregistrement, un redémarrage du service d’arrière-plan peut le faire disparaître.                                           |
| La limite de brouillons est atteinte                                              | Exporter les rapports à conserver, puis supprimer un brouillon local avant de recommencer. Si aucun brouillon n’est visible, attendre l’expiration des autres brouillons de la session.                      |
| Le statut de l’abonnement est indisponible                                        | Actualiser l’abonnement. Ce message indique que les données ne sont pas disponibles et ne signifie pas que l’abonnement a expiré.                                                                            |
| Le popup affiche « Protégé dans ce navigateur », mais Firefox n’ouvre aucune page | Éteindre le VPN intégré à Firefox, ou l’extension qui envoie les pages vers un autre proxy, puis recharger la page. Hors sites exclus, FuzeVPN refuse toute page qui ne passe pas par son serveur.           |
| La liste des favoris est indisponible                                             | Actualiser les emplacements. Attendre la confirmation de la liste avant de retirer un favori.                                                                                                                |

## Vérification d’un paquet

Dans PowerShell, comparer le SHA-256 du ZIP au premier champ du fichier
`.sha256` fourni avec lui. Adapter le nom au navigateur choisi.

```powershell
$zip = '.\releases\fuzevpn-firefox-v1.1.20.zip'
$attendu = ((Get-Content -Raw -LiteralPath ([IO.Path]::ChangeExtension($zip, '.sha256'))) -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $attendu) {
    throw 'Le SHA-256 du paquet ne correspond pas au fichier fourni.'
}
```

Mozilla documente le [chargement temporaire](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)
et les [réglages proxy de Firefox](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/proxy/settings).
