# Open Trackmania Matchmaking Bot

This is a WIP open source project for creating a matchmaking bot in discord. 

## Production

### Turning the bot on and off

The `bmm-power-prod` Lambda turns the bot on and off. Invoke it with one of:

| Event | What it does |
| --- | --- |
| `{"state": "on"}` | Starts the instance and the bot's task. The bot is back in 3–5 minutes. |
| `{"state": "off"}` | Stops the bot's task, then removes its instance. |
| `{"state": "status"}` | Reports the instance, the task and where the Elastic IP is attached. Changes nothing. |

For one click, open `bmm-power-prod` in the AWS Lambda console, go to the **Test** tab, and save each event above as a test event (`on`, `off`, `status`). After that, pick one and press **Test**. From a terminal:

```
aws lambda invoke --function-name bmm-power-prod --cli-binary-format raw-in-base64-out --payload '{"state": "off"}' /dev/stdout
```

While the bot is off, only its Elastic IP is billed ($0.005/hr, about $3.65 a month). The address stays allocated, so the bot comes back on the same IP and `bmm.skiff.dev` never has to change. The Elastic IP stack also retains the address if the stack is ever deleted.

A deploy turns the bot on first: the deploy can't finish while the service has nowhere to run. If the bot should stay off, turn it off again after the deploy.

### Elastic IP

`bmm-attach-eip-prod` attaches the Elastic IP to every instance the bot's auto scaling group launches, whether the bot was just turned on or AWS replaced the instance. No manual association is needed. The deploy checks that the address is attached and prints it in the run's summary.

## Development

WARNING! Deploying a stack locally can currently cost up to $10/mo. This is primarily due to the constant uptime of the ECS task.

1. Create an AWS account. (There are multiple resources online about how to do this, and it's free). 

2. Create `.env` file in `/lib/mm-bot/` and update the required variables:
    ```
        SECRETS_BUCKET=secrets.json
        PLAYER_PROFILES_TABLE=tm-mm-bot-player-profiles-dev-<account-id>
        PLAYER_ELOS_TABLE=tm-mm-bot-player-elos-dev-<account-id>
        MATCH_RESULTS_TABLE=tm-mm-bot-match-results-dev-<account-id>
        MATCH_QUEUES_TABLE=tm-mm-bot-match-queues-dev-<account-id>
        MATCHES_PLAYED_TABLE=tm-mm-bot-matches-played-dev-<account-id>
        LEADERBOARDS_TABLE=tm-mm-bot-leaderboards-dev-<account-id>
        RANKS_TABLE=tm-mm-bot-ranks-dev-<account-id>
        LEADERBOARD_RANKS_TABLE=tm-mm-bot-leaderboard-ranks-dev-<account-id>
        NEXT_BOT_MATCH_ID_TABLE=tm-mm-bot-next-bot-match-id-dev-<account-id>
        PERSISTED_MATCHES_TABLE=tm-mm-bot-persisted-matches-dev-<account-id>
        MATCHES_PLAYED_TABLE=tm-mm-bot-matches-played-dev-<account-id>
        AWS_ACCESS_KEY_ID=<your-id>
        AWS_SECRET_ACCESS_KEY=<your-access-key>
        AWS_DEFAULT_REGION=<your-region>
    ```
    These will be used when you run your container locally for faster testing. 

3. Set environment variable `STAGE="dev"` on your system. This will be used to differentiate resources to deploy for prod vs development and testing. 

4. If this is the first time building the stack, run `cdk bootstrap` to bootstrap the resources being deployed

5. Run `cdk deploy` to deploy your stack to your AWS account. **IMPORTANT**: If you want to limit your spend, go to the AWS console and disable or terminate your ECS task and delete the flexible IP address. If you are only running the bot via your local docker container (for test or otherwise) you will not need these resources. 

6. Create a discord bot following a guide (you could follow [this one](https://www.ionos.com/digitalguide/server/know-how/creating-discord-bot/)).

7. Create `secrets.json` file anywhere, copy the snippet below, and update the required variables:
    ```
        {
            "UBI_AUTHS": ["Basic <login:password base64>"],
            "DISCORD_BOT_TOKEN": "<token>",
            "PASTES_IO_LOGIN": "<username>",
            "PASTES_IO_PASSWORD": "<password>",
            "PASTEFY_LOGIN": "<username>",
            "PASTEFY_PASSWORD": "<password>"
        }
    ```
    The bot now authenticates with Nadeo via a **service account**, not your personal Trackmania/Ubisoft login. Create one at [https://www.trackmania.com/player/service-account](https://www.trackmania.com/player/service-account) — you'll get a service-account *login* and set its *password*. Then take `<login>:<password>` and encode it via [this website](https://www.base64decode.org/) in *encode* mode. For example, if the service account login were "my" and password "pass", encoding "my:pass" returns "bXk6cGFzcw==", so you would set `"UBI_AUTHS": ["Basic bXk6cGFzcw=="]`. You can list multiple service-account auths in the array to rotate between them. Currently the pastefy server is hosted by Matrix/skiff. You will need to contact them for credentials!

8. Go to S3 and upload `secrets.json` to the bucket `tm-mm-bot-secrets-dev-<account_id>` at the root directory. 

9. Ensure you've installed docker (easy to look up). 

10. Now you have a bot, the required infrastructure launched, and the code the bot will use in `/lib/mm-bot`. Navigate to `/lib/mm-bot` and run `docker-compose up --build` to build and run the bot locally. You should see output something like this:
    ```
        $ discord.client logging in using static token
        $ discord.gateway Shard ID None has connected to Gateway (Session ID: d77e6960cc3dbd8d6201ce02f47c0d3d).
    ```

11. Go to the server with the bot added to it, and try running some commands. Now you can either use it or continue to develop this bot. Enjoy!

12. To stop running the bot, you should run `docker-compose stop` from the same directory (in a separate terminal instance if your logs are being output to the first instance), which will run through the necessary tear-down steps to remove queues from the discord server channels, etc. 

### Windows development differences

There's a minor change to the `docker-compose.yaml` file that needs to be made if you're running on windows. Instead of `0.0.0.0` for the localhost definition, use `127.0.0.1` for both. 

## Testing

For unit/integ tests, you'll want to use pytest. Simply install python3.11 locally, navigate to `/lib/mm-bot` and run `python3.11 -m pip install -r requirements.txt` then `python3.11 -m pytest`. 

## Committing and Pull Requests

If you want to make commits and pull requests to master, there are a few different requirements, since a GitHub action will deploy changes from master into the production environment in AWS, immediately taking effect on the bot (if tests pass). So you will need:

1. Install pre-commit

2. Run `pre-commit install --config lib/mm-bot/.pre-commit-config.yaml`

3. Run `pre-commit run --config lib/mm-bot/.pre-commit-config.yaml --all-files` and address all issues.

4. Make your pull request, which will validate the same checks. 

## Commands

### Create Queue

Creating a new queue means creating a set of maps which are tied to an in-game campaign, for which a single random map in that campaign will be selected during a match. This queue will occupy a dedicated discord text channel, and can ping players who opt into a role dedicated to that queue, and can contribute to a number of assigned leaderboards upon players completed matches in that queue.

#### Usage:

`/create_queue <queue_id> <campaign_club_id> <campaign_id> <match_club_id> <channel_id> <type>`

#### Parameters:

* `queue_id` - The identifier for the queue, also the name which will be displayed for the queue. 

* `campaign_club_id` - The ID of the club which contains the campaign to use for the maps in the queue. Can be found on TMIO: `https://trackmania.io/#/clubs/<campaign_club_id>`

* `campaign_id` - The ID of the campaign to use for the maps in the queue. Can be found on TMIO: `https://trackmania.io/#/campaigns/<campaign_club_id>/<campaign_id>`

* `match_club_id` - The ID of the club which hosts the Nadeo events or "matches" generated by the queue. 

* `channel_id` - The ID of the discord channel to display the queue, allowing players to join and receive pings for the queue. 

* `type` - The type of queue this is for. Currently supports `1v1v1v1` and `2v2` as valid types. 

### Add Queue to Leaderboard

TODO

### List Queues

TODO 

### Link Ping Role to Queue

TODO

### Set Primary Leaderboard for Queue

TODO

### Create Leaderboard

TODO

### List Leaderboards

TODO

### Refresh Leaderboards

TODO

### Set Main Leaderboard

TODO

### Create Rank

TODO

### Link Rank Role

TODO

### Refresh Player Rank

TODO

### Set Bot Messages Channel

TODO

### Link Pings Role

TODO

### Cancel Match

TODO

### Set Profile Channel

Setting a profile channel will redirect all `/profile` commands to this channel, and make them non-ephemeral (everyone with access to that text channel can see it). 

#### Usage:

`/set_profile_channel <channel_id>`

#### Parameters:

* `channel_id` - The ID of the discord channel to display the profile embed when `/profile` is called. Must be a text channel. 

### Ping

Pings the bot messages channel with `Pong!`

#### Usage

`/ping`

### Scrims

Instead of queueing, a player (or a party) can open a scrim room: a private text channel in the scrim category where they set up unranked matches against players they invite. In the room:

* The host picks a mode (`2v2`, `2v2 Bo5`, `1v1v1v1` or `1v1`) and a mappack. Mappacks are the campaigns of the active queues, or any club campaign by its trackmania.io link.
* Anyone in the room invites players by @mentioning them in the channel (or with `/scrim_invite`). Invited players can see the room and accept or decline. A partied player brings their teammate along.
* Players use Switch Side to pick their team in 2v2 modes.
* The host presses Start Scrim once the room has the right number of players. Results are posted in the room, and the roster stays together for rematches.

Scrims don't change elo, rank roles or matches played. A room closes when the host closes it, or after 30 minutes without activity between matches. Rooms only live in memory, so the bot deletes leftover room channels when it restarts.

#### Usage:

`/scrim`

`/scrim_invite <player>` (in the room)

`/scrim_kick <player>` (in the room, host only) - Removes a player or withdraws their invite.

### Set Scrim Category

Sets the category scrim rooms are created in. Scrims are unavailable until this is set.

#### Usage:

`/set_scrim_category <category>`

### Set Scrim Match Club

Sets the club hosting scrim matches. By default, scrim matches are hosted by the match club of the queue the mappack came from, or of any queue for custom mappacks.

#### Usage:

`/set_scrim_match_club <club_id>`

## Contact

The current owner and sole contributor to this package is @Nixotica, available on most platforms via that same alias. 