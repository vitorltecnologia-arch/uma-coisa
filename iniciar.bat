@echo off
chcp 65001 >nul
title Uma Coisa Por Vez
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  O Node.js nao esta instalado.
  echo  Baixe e instale a versao LTS em https://nodejs.org e depois abra este arquivo de novo.
  echo.
  start https://nodejs.org
  pause
  exit /b
)
if not exist node_modules (
  echo Instalando pela primeira vez, aguarde...
  call npm install
)
echo.
echo  Uma Coisa Por Vez esta ligado. Deixe esta janela aberta para receber os lembretes.
echo  Para desligar, feche esta janela.
echo.
start "" http://localhost:3000
call npm start
pause
