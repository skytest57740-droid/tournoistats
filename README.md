# Tournoi Stats Bot

Bot Discord pour generer une image de stats joueur.

## Commande

```text
/tournoi pseudo:Nol760
```

## Variables Railway

Obligatoires :

```text
DISCORD_TOKEN=token_du_bot_discord
CLIENT_ID=id_application_discord
```

Optionnel pour tester instantanement sur un seul serveur Discord :

```text
GUILD_ID=id_du_serveur_discord
```

Autres options :

```text
COMMAND_NAME=tournoi
STATS_FILE=stats.txt
BACKGROUND_FILE=stats-background.png
OUTPUT_DIR=generated
```

## Railway

Railway detecte automatiquement `package.json`.

Commande de lancement :

```text
npm start
```

## Fichiers importants

- `index.js` : code du bot
- `package.json` : dependances et script start
- `package-lock.json` : versions exactes des dependances
- `stats.txt` : stats exportees
- `stats-background.png` : background de l'image
