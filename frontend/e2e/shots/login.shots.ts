import { defineShots } from "../../tools/ui-shots/kit"

/** ログイン画面。社長が自分のスマートフォンから使うので、その幅でも撮る */

defineShots({
  screen: "login",
  title: "ログイン",
  api: {},
  states: [
    {
      id: "password",
      title: "通常",
      path: "/login",
      setup: (page) => page.context().clearCookies(),
      ready: (page) => page.getByRole("heading", { name: "ログイン" }),
      viewports: ["phone", "tablet-portrait", "pc"],
    },
  ],
})
