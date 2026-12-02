/*
 * Copyright 2024-2025 Hewlett Packard Enterprise Development LP
 * Other additional copyright holders may be indicated within.
 *
 * The entirety of this work is licensed under the Apache License,
 * Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License.
 *
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as vscode from "vscode";
import {
  getChplHome,
  getCLSConfig,
  getChplCheckConfig,
  setChplHome,
} from "./configuration";
import { ChplCheckClient, CLSClient } from "./ChapelLanguageClient";
import { checkChplHome, findPossibleChplHomes } from "./ChplPaths";
import { registerDebugCommands } from "./debug";
import * as fs from "fs";
import { registerChapelTaskProvider } from "./task";
import { ChplTerminalLinkProvider } from "./TerminalLinks";
import { createLogger } from "./logger";
import { RESTART_DEBOUNCE_MS } from "./constants";

let chplcheckClient: ChplCheckClient;
let clsClient: CLSClient;

export interface ChapelExtensionApi {
  chplcheck: ChplCheckClient;
  cls: CLSClient;
}

function pickMyOwnChplHome() {
  vscode.window
    .showInputBox({
      placeHolder:
        "Enter the path to CHPL_HOME (possibly run `chpl --print-chpl-home` in the terminal to find it)",
    })
    .then((selection) => {
      if (selection !== undefined) {
        setChplHome(selection);
      }
    });
}
function selectChplHome(choices: string[]) {
  const pickMyOwn = "None of these - let me pick my own";
  choices.push(pickMyOwn);

  vscode.window
    .showQuickPick(choices, {
      placeHolder: "Select a CHPL_HOME",
    })
    .then((selection) => {
      if (selection === pickMyOwn) {
        pickMyOwnChplHome();
      } else if (selection !== undefined) {
        setChplHome(selection);
      }
    });
}

export function activate(context: vscode.ExtensionContext): ChapelExtensionApi {
  const logger = createLogger();
  logger.info("Chapel extension activated");

  context.subscriptions.push(
    vscode.commands.registerCommand("chapel.findChplHome", async () => {
      // show a selection to let the user select the proper CHPL_HOME
      let choices = findPossibleChplHomes();
      if (choices.length === 0) {
        pickMyOwnChplHome();
      } else {
        selectChplHome(choices);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("chapel.searchDocs", async () => {
      const keyword = await vscode.window.showInputBox({
        placeHolder: "Enter a keyword to search the Chapel documentation",
        prompt: "Search Chapel Documentation",
      });
      if (keyword === undefined || keyword === "") {
        return;
      }
      const url = `https://chapel-lang.org/docs/search.html?q=${encodeURIComponent(
        keyword
      )}&check_keywords=yes&area=default#`;
      await vscode.commands.executeCommand("simpleBrowser.show", url);
    })
  );

  chplcheckClient = new ChplCheckClient(
    getChplCheckConfig(),
    "chplcheck",
    logger
  );
  clsClient = new CLSClient(getCLSConfig(), "chpl-language-server", logger);

  // Restart language server command
  context.subscriptions.push(
    vscode.commands.registerCommand("chplcheck.restart", async () => {
      logger.info("restarting chplcheck server");
      await chplcheckClient.restart();
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "chpl-language-server.restart",
      async () => {
        logger.info("restarting chpl-language-server server");
        await clsClient.restart();
      }
    )
  );
  let restartTimeout: ReturnType<typeof setTimeout> | undefined;
  let configRestartTimeout: ReturnType<typeof setTimeout> | undefined;

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration("chapel")) {
        logger.debug("Configuration changed, queuing server restart");
        if (configRestartTimeout !== undefined) {
          clearTimeout(configRestartTimeout);
        }
        configRestartTimeout = setTimeout(async () => {
          configRestartTimeout = undefined;
          logger.debug("Restarting servers due to configuration change");
          try {
            await Promise.all([
              chplcheckClient.resetConfig(getChplCheckConfig()),
              clsClient.resetConfig(getCLSConfig()),
            ]);
          } catch (error) {
            logger.error(`Failed to reconfigure language servers: ${error}`);
          }
        }, RESTART_DEBOUNCE_MS);
      }
    })
  );

  const clsCommandWatcher = vscode.workspace.createFileSystemWatcher(
    "**/.cls-commands.json"
  );
  context.subscriptions.push(clsCommandWatcher);
  clsCommandWatcher.onDidChange(async () => {
    logger.debug(".cls-commands.json changed, queuing language server restart");
    if (restartTimeout !== undefined) {
      clearTimeout(restartTimeout);
    }
    restartTimeout = setTimeout(async () => {
      restartTimeout = undefined;
      logger.debug("Restarting language server due to .cls-commands.json change");
      try {
        await clsClient.stop();
        await clsClient.start();
      } catch (error) {
        logger.error(`Failed to restart language server: ${error}`);
      }
    }, RESTART_DEBOUNCE_MS);
  });

  const masonCommandWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.workspace.workspaceFolders?.[0] || "", "Mason.{toml,lock}")
  );
  context.subscriptions.push(masonCommandWatcher);
  masonCommandWatcher.onDidChange(async () => {
    logger.debug("Mason.toml or Mason.lock changed, queuing language server restart");
    if (restartTimeout !== undefined) {
      clearTimeout(restartTimeout);
    }
    restartTimeout = setTimeout(async () => {
      restartTimeout = undefined;
      logger.debug("Restarting language server due to Mason.toml or Mason.lock change");
      try {
        await clsClient.stop();
        await clsClient.start();
      } catch (error) {
        logger.error(`Failed to restart language server: ${error}`);
      }
    }, RESTART_DEBOUNCE_MS);
  });

  // Start the language server once the user opens the first text document
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(async () => {
      try {
        await Promise.all([chplcheckClient.start(), clsClient.start()]);
      } catch (error) {
        logger.error(`Failed to start language servers: ${error}`);
      }
    })
  );

  vscode.window.registerTerminalLinkProvider(new ChplTerminalLinkProvider());


  registerDebugCommands(context);
  registerChapelTaskProvider(context);

  return { chplcheck: chplcheckClient, cls: clsClient };
}

export function deactivate() {
  return Promise.all([chplcheckClient.stop(), clsClient.stop()]);
}
