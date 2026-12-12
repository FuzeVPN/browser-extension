# Installer FuzeVPN 1.1.7 localement

Depuis les sources, utiliser Node.js 24 et lancer `npm ci`, puis `npm run build`.
Les [instructions de construction](../BUILDING.md) détaillent les prérequis.
Pour utiliser un paquet déjà compilé, extraire le ZIP correspondant au navigateur.
Le dossier à charger doit contenir `manifest.json` à sa racine.

| Navigateur | Dossier après compilation | Archive pour un essai local  |
| ---------- | ------------------------- | ---------------------------- |
| Chrome     | `dist/chrome`             | `fuzevpn-chrome-v1.1.7.zip`  |
| Edge       | `dist/edge`               | `fuzevpn-edge-v1.1.7.zip`    |
| Firefox    | `dist/firefox`            | `fuzevpn-firefox-v1.1.7.zip` |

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

## Connexion et périmètre

Le bouton ouvre l'espace client à `https://app.fuzevpn.com/extension/connect` via
l'identité native du navigateur. Le code unique et PKCE sont échangés avec
`https://api.fuzevpn.com`. La protection concerne le trafic Web de ce navigateur
selon le proxy et les exclusions choisis. Les autres applications restent hors de ce périmètre.

Si le bouton indique **Déconnecter et se connecter**, continuer arrête la protection
du navigateur pendant l’authentification. Vérifier l’avertissement avant de confirmer.

## Utilisation et reprise

- **Déconnecter** arrête le VPN. Pour quitter aussi le compte, ouvrir **Réglages**
  puis choisir **Se déconnecter du compte**. Après une déconnexion locale,
  l’extension indique séparément si le service a confirmé la révocation des sessions.
- Si une action devient indisponible après le redémarrage de l’extension,
  vérifier le compte affiché avant de réessayer. Une adresse IP indisponible
  ne suffit pas à déterminer si le VPN est actif. Consulter l’état de protection.
- Si le stockage du navigateur est indisponible, attendre son rétablissement
  avant de relancer une suppression refusée. Pour conserver un diagnostic,
  choisir **Exporter le rapport** avant de fermer le navigateur.

## Vérification d’un paquet

Dans PowerShell, comparer le SHA-256 du ZIP au premier champ du fichier
`.sha256` fourni avec lui. Adapter le nom au navigateur choisi.

```powershell
$zip = '.\releases\fuzevpn-firefox-v1.1.7.zip'
$attendu = ((Get-Content -Raw -LiteralPath ([IO.Path]::ChangeExtension($zip, '.sha256'))) -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $attendu) {
    throw 'Le SHA-256 du paquet ne correspond pas au fichier fourni.'
}
```

Mozilla documente le [chargement temporaire](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)
et les [réglages proxy de Firefox](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/proxy/settings).
