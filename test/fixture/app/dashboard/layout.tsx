import { applyNavDemo } from "@/components/demo/nav-demo" // @demo

export default function Layout() {
  let mobileNav = "tabs"
  let demoMenu = null // @demo
  ;({ mobileNav, demoMenu } = applyNavDemo()) // @demo
  return <div>{demoMenu /* @demo */}{mobileNav}</div>
}
