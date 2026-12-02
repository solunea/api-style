# API Style

API statique JSON pour gérer des styles d'image IA (prompt, background, variables, image de référence).  
Hébergée sur Git, accessible depuis n'importe quelle application web JS via GitHub raw / jsDelivr CDN.

## Structure

```
api-style/
├── data/
│   └── styles.json           # Données source (éditer ici)
├── api/
│   ├── styles.json           # Liste de tous les styles (généré)
│   └── styles/
│       └── {id}.json         # Détail d'un style (généré)
├── images/                   # Images des styles (stockées dans le repo)
├── uploads/                  # Dossier temporaire pour les uploads
├── admin/                    # Interface web d'administration
├── scripts/
│   ├── build.js              # Génère les fichiers API
│   └── add-style.js          # Assistant interactif CLI
├── server.js                 # Serveur admin local (port 3003)
└── package.json
```

## Format d'un style

```json
{
  "id": "neon-glow",
  "title": "Neon Glow",
  "model": "prunaai/z-image-turbo",
  "description": "Style néon lumineux aux couleurs vives et contrastées.",
  "prompt": "A vibrant neon-lit illustration of {{subject}} with {{primary_color}} glow and {{accent_color}} highlights...",
  "background_prompt": "A dark cityscape environment with glowing {{primary_color}} neon signs and {{accent_color}} light reflections on wet surfaces...",
  "variables": ["subject", "primary_color", "accent_color"],
  "image": "images/neon-glow.jpg",
  "tags": ["neon", "glow", "cyberpunk"],
  "removeBackground": false,
  "supportImageReference": true,
  "createdAt": "2026-02-10T12:22:00Z"
}
```

### Champs

| Champ | Description |
|---|---|
| `model` | Modèle utilisé par les aperçus et par Cannelle. Valeurs possibles `prunaai/z-image-turbo` (par défaut), `prunaai/p-image-ideogram` et `ideogram-ai/ideogram-4-6`. |
| `prompt` | Prompt principal pour générer une image dans ce style. Utilise des `{{variables}}` remplaçables. |
| `background_prompt` | Prompt dédié au décor/environnement. Fonctionne en arrière-plan ET en premier plan (profondeur). |
| `variables` | Liste des variables détectées dans le prompt (`subject`, `primary_color`, `accent_color`, etc.). |
| `tags` | Tags précis et mots-clés généraux de recherche en anglais, dans un même tableau (ex. `cross-hatching`, `pencil`, `drawing`, `serious`). |
| `removeBackground` | Si `true`, le fond de l'image générée doit être supprimé (sujet détouré). |
| `supportImageReference` | Si `true`, ce style est optimisé pour le mode **img2img / style transfer** (pas de `{{subject}}`, le prompt décrit uniquement le style visuel à appliquer sur une image fournie par l'utilisateur). |

## Utilisation

### Interface admin (recommandé)

```bash
npm run dev
```

Ouvre http://localhost:3003 — permet de :
- Ajouter, modifier, supprimer des styles
- Uploader des images
- **Auto-remplir les champs avec l'IA** (Gemini 3 Pro via Replicate) à partir d'une image
- Re-analyser les images existantes avec l'IA
- Publier sur GitHub en un clic

Le sélecteur **Modèle de génération** définit le modèle du style pour ses images et ses décors. Les aperçus avec et sans fond utilisent ce choix. La génération en lot respecte le modèle de chaque style.

Dans le formulaire, les aperçus et les images importées restent dans `uploads/` jusqu’à l’enregistrement du style. **Annuler** interrompt l’agrandissement, l’analyse et la génération en cours, puis supprime les fichiers du brouillon. Les aperçus déjà enregistrés restent disponibles.

- **Ideogram 4.6** reçoit la scène de test choisie en haut de la page, l’image de style du formulaire et le prompt. Il conserve les proportions de la scène et reprend les effets visuels de l’image de style. Une image de style seule peut guider la génération du sujet d’exemple. La qualité d’aperçu est réglée sur `very_low`.
- **P-Image Ideogram** analyse séparément la scène et l’image de style. Le rendu et la palette passent en tête du prompt, avant les détails de la scène. Les variantes avec et sans fond partagent cette analyse. Avec une image de style, la réécriture automatique du prompt est désactivée pour conserver ces instructions. Le modèle garde le réglage `very low`.
- **Z-Image Turbo** reçoit en mode **Image directe** l'image originale et une courte description des traits distinctifs du sujet. Une seule analyse alimente les deux variantes d'aperçu et les styles Z-Image Turbo du lot. Si l'analyse échoue, la génération se poursuit à partir de l'image. Une **Force img2img** plus basse conserve davantage de détails de la référence.

Ideogram 4.6 et P-Image Ideogram utilisent les couleurs **Principale**, **Secondaire** et **Accent** des réglages pour leurs aperçus. L’image de style guide le traitement visuel. **Fond (détourage)** règle la couleur du fond uniforme de la variante à détourer.

Pour un nouveau style, le sélecteur **Côté long minimal de l’image de style** fixe la taille de l’image importée. Par défaut, P-Image Upscale agrandit les fichiers JPG, PNG ou WebP fixes sous **1 536 px** en conservant leurs proportions. La référence agrandie est encodée en WebP (qualité 90) avec sa transparence. L’analyse, l’aperçu et l’enregistrement partagent une seule préparation par image et par taille. **Taille originale** conserve le fichier importé.

Les routes de création/modification acceptent le champ `model`. Une création sans ce champ utilise Z-Image Turbo et une modification sans ce champ conserve le choix existant. Une valeur non prise en charge renvoie une erreur 400. La route `/api/generate-preview` accepte un modèle explicite ou utilise celui de `style_id`, puis Z-Image Turbo. Elle produit des aperçus temporaires. Les exports liste et détail incluent le champ `model`.

Pour Ideogram 4.6 et P-Image Ideogram, `/api/generate-preview` accepte une URL ou un chemin dans `images/` via `style_image` dans le JSON. Pour utiliser un fichier avant de sauvegarder le style, envoyer le fichier dans `style_image` et le JSON dans `preview` avec `multipart/form-data`. Un style enregistré fournit son image lorsque `style_image` est absent. En lot, chaque style fournit sa propre image et les styles P-Image Ideogram partagent la description de la scène.

### Auto-remplissage IA

L'IA analyse l'image uploadée et génère automatiquement : titre, description, prompt, background prompt et tags.

Choisissez le modèle avant de cliquer sur **Auto-remplir avec IA**. Ideogram 4.6 utilise des instructions courtes pour reproduire les effets distinctifs de l’image de style. Les prompts placent `{{primary_color}}` sur les grandes zones du style et `{{accent_color}}` sur ses détails contrastés. API Style résout ces variables dans les aperçus et Cannelle les remplace par les couleurs du design. P-Image Ideogram privilégie une description concise de la composition et du rendu. Z-Image Turbo utilise des descriptions plus détaillées des contours, des ombres et des textures. Chaque modèle produit des variantes pour le fond et le détourage. La régénération en lot utilise le modèle enregistré de chaque style. Pour appliquer ces consignes à un style existant, relancez son auto-remplissage puis enregistrez le résultat.

Les tags combinent 4 à 8 termes précis avec 3 à 6 mots-clés généraux en anglais, selon le style :
- Ambiance : `childlike`, `playful`, `serious`, `professional`, `soft`, `colorful`, `dark`, `dreamy`.
- Technique et médium : `technical`, `pencil`, `drawing`, `sketch`, `painting`, `watercolor`, `gouache`, `ink`, `charcoal`, `engraving`, `collage`, `photography`, `3d`, `vector`, `handcrafted`.
- Esthétique : `minimalist`, `geometric`, `retro`, `comic`, `pixel-art`.

Ces mots-clés sont conservés dans le champ `tags`, disponible dans la liste et le détail des styles. Les styles existants ont également été enrichis à partir de leurs descriptions, en conservant leurs tags précédents. La recherche de l'admin utilise déjà ce champ. La nouvelle consigne IA réserve les instructions de cadrage aux prompts.

Le prompt généré s'adapte selon le mode :
- **Text-to-image** (par défaut) — Prompt avec `{{subject}}`, description complète du style + sujet
- **Image reference** (`supportImageReference` coché) — Prompt style transfer sans `{{subject}}`, focalisé sur le rendu visuel à appliquer (technique, couleurs, textures, ambiance)

### CLI

```bash
npm run add
```

### Ajouter manuellement

Éditer `data/styles.json`, placer l'image dans `images/`, puis lancer `npm run build`.

### Endpoints

Les fichiers JSON sont accessibles publiquement via GitHub raw (CORS supporté, cache ~5 min) :

| Endpoint | URL |
|---|---|
| Tous les styles | `https://raw.githubusercontent.com/solunea/api-style/main/api/styles.json` |
| Un style | `https://raw.githubusercontent.com/solunea/api-style/main/api/styles/{id}.json` |
| Image | `https://raw.githubusercontent.com/solunea/api-style/main/images/{filename}` |

### Exemple depuis une app JS

```js
const BASE = 'https://raw.githubusercontent.com/solunea/api-style/main/api';
const IMG_BASE = 'https://raw.githubusercontent.com/solunea/api-style/main';

// Tous les styles
const styles = await fetch(`${BASE}/styles.json`).then(r => r.json());

// Recherche par mot-clé général
const pencilStyles = styles.filter(s => (s.tags || []).includes('pencil'));

// Un style spécifique
const style = await fetch(`${BASE}/styles/${styles[0].id}.json`).then(r => r.json());

// URL complète de l'image
const imageUrl = `${IMG_BASE}/${style.image}`;

// Remplacer les variables dans le prompt
let prompt = style.prompt
  .replace('{{subject}}', 'a cat wearing sunglasses')
  .replace('{{primary_color}}', 'electric blue')
  .replace('{{accent_color}}', 'hot pink');
```

## API Admin (localhost)

| Méthode | Route | Description |
|---|---|---|
| `GET` | `/api/styles` | Liste tous les styles |
| `GET` | `/api/styles/:id` | Détail d'un style |
| `POST` | `/api/styles` | Créer un style |
| `PUT` | `/api/styles/:id` | Modifier un style |
| `DELETE` | `/api/styles/:id` | Supprimer un style |
| `POST` | `/api/upload` | Uploader une image |
| `POST` | `/api/style-drafts` | Ouvrir un brouillon. Envoyer son identifiant dans `X-Style-Draft` pour les traitements du formulaire. |
| `DELETE` | `/api/style-drafts/:id` | Annuler les traitements et supprimer les images temporaires du brouillon |
| `POST` | `/api/upscale-style-image` | Agrandir la référence. Le champ `output_format=webp` sélectionne le WebP. |
| `POST` | `/api/analyze` | Analyser une image avec l'IA |
| `DELETE` | `/api/previews` | Supprimer les fichiers d’aperçu transmis dans `urls` qui ne sont utilisés par aucun style |
| `POST` | `/api/build` | Regénérer les fichiers API |
| `POST` | `/api/push` | Build + commit + push GitHub |

## Déploiement

1. Modifier les styles via l'interface admin (`npm run dev`)
2. Cliquer **🚀 Publier sur CDN** — build + commit + push automatique
3. Les fichiers sont disponibles en ~5 min sur GitHub raw
