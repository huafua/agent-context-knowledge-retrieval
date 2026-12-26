**將第5節的AI執行文檔丟給copilot讓其執行**

- 問題及解決方案：

  - 我本機沒有沒有安裝docker：wsl中安裝了docker，要求使用wsl中的docker
  - docker compose -d up過程中，backend拉取套件`uv==0.12.x`失敗：要求其使用nexus.devops.foxconn的`uv==0.14.0`
- 產出

  - 成功執行了docker compose -d up並拉起了三個容器

    ![img](assets/Note/compose-up-successfully.png)

  - **Backend**

    - 容器内


        ![backend-read-container](assets/Note/backend-read-container.png)

        ![backend-live-container](assets/Note/backend-live-container.png)  

    - 瀏覽器

        ![backend-ready-browser](assets/Note/backend-ready-browser.png)
        ![backend-live-browser](assets/Note/backend-live-browser.png)

  - **mysql**

    ![mysql](assets/Note/mysql.png)

  - **frontend**

    ![frontend](assets/Note/frontend.png)
