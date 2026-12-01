# Avant

Statische [Hugo](https://gohugo.io/)-site voor lesmateriaal en cursussen.

## Lokaal bouwen

Vereisten: **Hugo Extended** (zie `.hugo-version`) voor het bouwen van de site, en optioneel **Node.js** voor lokale ontwikkelscripts (`npm run dev`).

```bash
# Lokale ontwikkelserver starten
hugo server

# Productiebuild genereren
hugo --gc --minify
```

## Deployment

De site wordt automatisch gebouwd en gepubliceerd via GitHub Pages (`.github/workflows/hugo.yaml`) bij elke push naar `main`.
