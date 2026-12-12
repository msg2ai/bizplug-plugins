# Adapters for identity

The other folders here are industries: `vacation-rentals/`, `restaurants/`, `retail/`. This one is not. It is for
adapters that say **who a plug-in is dealing with**, by BizPlug's [`identity/1` contract](../kit/contracts/identity-1.md)
(**DRAFT**), whatever the business sells.

**BizPlug does not call `identity/1` yet**, and the listing check does not accept it: nothing here can be connected
to a plug-in today. A business's customers sign in to a plug-in with what BizPlug has now.

**One adapter is here:** [`oidc/`](oidc/README.md), for any identity provider that speaks OpenID Connect. A person
signs in at the provider, on its own page, and the plug-in is told who it was, with the profile fields it asked for.
It ran against a stand-in provider only; its page says what was never run.

An identity provider that does not speak OpenID Connect (a member system, a wallet) gets an adapter of its own:
[the kit's how-to](../kit/HOWTO-payment-identity.md#a-sign-in-page-for-a-person) shows the two functions and the page
it needs.
